// Package client is the OpenMap GraphQL client the provider uses (REQ-INT-013, ADR-081).
//
// It posts one operation at a time to the API's GraphQL endpoint with a bearer token. The token is either given
// (a token minted elsewhere) or obtained with the OAuth 2.0 client-credentials grant from Keycloak with the tenant's
// automation client (`openmap-automation`), cached until shortly before it expires. GraphQL errors come back as one
// error naming every message.
package client

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

// GraphQLPath is where the API serves GraphQL below its base URL.
const GraphQLPath = "/graphql"

// tokenRefreshMargin is how long before a client-credentials token expires a new one is fetched.
const tokenRefreshMargin = 30 * time.Second

// Config is everything the client needs; the provider fills it from its configuration and environment.
type Config struct {
	// Endpoint is the API's base URL (its GraphQL endpoint is Endpoint + GraphQLPath).
	Endpoint string
	// Token is a bearer token; when empty, the client-credentials fields are used.
	Token        string
	TokenURL     string
	ClientID     string
	ClientSecret string
	// CAFile is a PEM bundle the API's (and Keycloak's) certificates are verified against, beside the system roots.
	CAFile  string
	Timeout time.Duration
	// UserAgent names the provider and its version in every request.
	UserAgent string
}

// Client talks to one OpenMap API.
type Client struct {
	cfg   Config
	http  *http.Client
	mu    sync.Mutex
	token string
	until time.Time
}

// New validates the configuration and builds a client.
func New(cfg Config) (*Client, error) {
	if strings.TrimSpace(cfg.Endpoint) == "" {
		return nil, errors.New("endpoint is required")
	}
	if cfg.Token == "" && (cfg.TokenURL == "" || cfg.ClientID == "" || cfg.ClientSecret == "") {
		return nil, errors.New("give either token, or token_url, client_id and client_secret")
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if cfg.CAFile != "" {
		pem, err := os.ReadFile(cfg.CAFile)
		if err != nil {
			return nil, fmt.Errorf("ca_file: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("ca_file holds no PEM certificate")
		}
		transport.TLSClientConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	}
	return &Client{cfg: cfg, http: &http.Client{Timeout: cfg.Timeout, Transport: transport}}, nil
}

func (c *Client) bearer(ctx context.Context) (string, error) {
	if c.cfg.Token != "" {
		return c.cfg.Token, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != "" && time.Now().Before(c.until) {
		return c.token, nil
	}
	form := url.Values{"grant_type": {"client_credentials"}, "client_id": {c.cfg.ClientID}, "client_secret": {c.cfg.ClientSecret}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.TokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("content-type", "application/x-www-form-urlencoded")
	res, err := c.http.Do(req)
	if err != nil {
		return "", fmt.Errorf("token request: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return "", err
	}
	if res.StatusCode != http.StatusOK {
		return "", fmt.Errorf("token request: HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	var tok struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &tok); err != nil || tok.AccessToken == "" {
		return "", errors.New("token response carries no access_token")
	}
	c.token = tok.AccessToken
	c.until = time.Now().Add(time.Duration(tok.ExpiresIn)*time.Second - tokenRefreshMargin)
	return c.token, nil
}

// Error is a GraphQL error response: every message the API returned.
type Error struct {
	Messages []string
}

func (e *Error) Error() string {
	return "OpenMap API: " + strings.Join(e.Messages, "; ")
}

// readRetryDelay is the pause before a read is sent again after its connection failed.
const readRetryDelay = 500 * time.Millisecond

// isMutation says whether an operation writes; only reads are sent again after a connection failure.
func isMutation(query string) bool {
	return strings.HasPrefix(strings.TrimSpace(query), "mutation")
}

// Do runs one GraphQL operation and decodes its data into out (a pointer to a struct shaped like the selection). A
// read whose connection fails is sent once more; a write never is, since it may have been applied.
func (c *Client) Do(ctx context.Context, query string, variables map[string]any, out any) error {
	err := c.do(ctx, query, variables, out)
	var transport *transportError
	if err != nil && errors.As(err, &transport) && !isMutation(query) {
		select {
		case <-ctx.Done():
			return err
		case <-time.After(readRetryDelay):
		}
		return c.do(ctx, query, variables, out)
	}
	return err
}

// transportError is a request that failed before an HTTP response came back.
type transportError struct{ err error }

func (e *transportError) Error() string { return "OpenMap API: " + e.err.Error() }
func (e *transportError) Unwrap() error { return e.err }

func (c *Client) do(ctx context.Context, query string, variables map[string]any, out any) error {
	token, err := c.bearer(ctx)
	if err != nil {
		return err
	}
	payload, err := json.Marshal(map[string]any{"query": query, "variables": variables})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.cfg.Endpoint, "/")+GraphQLPath, bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	req.Header.Set("authorization", "Bearer "+token)
	if c.cfg.UserAgent != "" {
		req.Header.Set("user-agent", c.cfg.UserAgent)
	}
	res, err := c.http.Do(req)
	if err != nil {
		return &transportError{err: err}
	}
	defer func() { _ = res.Body.Close() }()
	body, err := io.ReadAll(res.Body)
	if err != nil {
		return &transportError{err: err}
	}
	var envelope struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return fmt.Errorf("OpenMap API: HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body)))
	}
	if len(envelope.Errors) > 0 {
		messages := make([]string, 0, len(envelope.Errors))
		for _, e := range envelope.Errors {
			messages = append(messages, e.Message)
		}
		return &Error{Messages: messages}
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("OpenMap API: HTTP %d", res.StatusCode)
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(envelope.Data, out)
}

// IsNotFound says whether an API error reports that the object is gone.
func IsNotFound(err error) bool {
	var e *Error
	if !errors.As(err, &e) {
		return false
	}
	for _, m := range e.Messages {
		if strings.Contains(strings.ToLower(m), "not found") {
			return true
		}
	}
	return false
}
