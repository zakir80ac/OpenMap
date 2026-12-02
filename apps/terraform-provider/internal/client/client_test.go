// T-678 REQ-INT-013 (ADR-081) — the provider's API client against stand-in endpoints: the client-credentials token is
// fetched once and reused, sent as a bearer token with the operation and its variables; GraphQL errors come back as
// one error naming every message, and "not found" is recognised; a configuration without credentials is refused.
package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestClientCredentialsAndGraphQL(t *testing.T) {
	var tokens atomic.Int32
	idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil || r.Form.Get("grant_type") != "client_credentials" || r.Form.Get("client_id") != "openmap-automation" || r.Form.Get("client_secret") != "s3cret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		tokens.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "tok-1", "expires_in": 900})
	}))
	defer idp.Close()
	var seen []map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != GraphQLPath || r.Header.Get("authorization") != "Bearer tok-1" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen = append(seen, body)
		if strings.Contains(body["query"].(string), "missing") {
			_ = json.NewEncoder(w).Encode(map[string]any{"errors": []map[string]any{{"message": "SLA 1 not found"}, {"message": "second"}}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"slas": []map[string]any{{"id": "a"}}}})
	}))
	defer api.Close()

	c, err := New(Config{Endpoint: api.URL + "/", TokenURL: idp.URL, ClientID: "openmap-automation", ClientSecret: "s3cret", Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Slas []struct{ ID string } `json:"slas"`
	}
	for range 2 {
		if err := c.Do(context.Background(), "{ slas { id } }", map[string]any{"x": 1}, &out); err != nil {
			t.Fatal(err)
		}
	}
	if len(out.Slas) != 1 || out.Slas[0].ID != "a" {
		t.Fatalf("decoded %+v", out)
	}
	if tokens.Load() != 1 {
		t.Fatalf("token fetched %d times, want once", tokens.Load())
	}
	if seen[0]["variables"].(map[string]any)["x"].(float64) != 1 {
		t.Fatalf("variables not sent: %+v", seen[0])
	}

	err = c.Do(context.Background(), "{ missing }", nil, nil)
	if err == nil || !strings.Contains(err.Error(), "SLA 1 not found; second") || !IsNotFound(err) {
		t.Fatalf("got %v", err)
	}
}

func TestConfigNeedsCredentials(t *testing.T) {
	if _, err := New(Config{Endpoint: "x"}); err == nil {
		t.Fatal("a client without a token or client credentials was accepted")
	}
	if _, err := New(Config{Token: "t"}); err == nil {
		t.Fatal("a client without an endpoint was accepted")
	}
	if _, err := New(Config{Endpoint: "x", Token: "t"}); err != nil {
		t.Fatal(err)
	}
}
