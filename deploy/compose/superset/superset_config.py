# REQ-UI-017 — Superset configuration for embedded analytics. Values come from the compose environment.
import os

SECRET_KEY = os.environ["SUPERSET_SECRET_KEY"]
SQLALCHEMY_DATABASE_URI = (
    f"postgresql+psycopg2://{os.environ['DATABASE_USER']}:{os.environ['DATABASE_PASSWORD']}"
    f"@{os.environ['DATABASE_HOST']}:{os.environ['DATABASE_PORT']}/{os.environ['DATABASE_DB']}"
    "?options=-csearch_path%3Dsuperset"
    # ADR-068: PostgreSQL takes TLS only; the server is verified against the internal services CA.
    f"&sslmode={os.environ.get('DATABASE_SSLMODE', 'verify-full')}"
    f"&sslrootcert={os.environ.get('DATABASE_SSLROOTCERT', '/run/openmap/ca/services-ca.crt')}"
)

# The API grants the embedded guest role its permissions through the security API at provisioning time.
FAB_ADD_SECURITY_API = True

FEATURE_FLAGS = {
    "EMBEDDED_SUPERSET": True,
    "DASHBOARD_RBAC": True,
    "ROW_LEVEL_SECURITY": True,
    "ALERT_REPORTS": True,
}

# Embedding into the OpenMap console: the console origin is injected by the API at runtime via guest tokens.
GUEST_ROLE_NAME = "OpenMapEmbedded"
GUEST_TOKEN_JWT_SECRET = SECRET_KEY
GUEST_TOKEN_JWT_EXP_SECONDS = 300
TALISMAN_ENABLED = False
WTF_CSRF_ENABLED = True
WTF_CSRF_EXEMPT_LIST = ["superset.views.core.log", "superset.security.api.guest_token"]
ENABLE_PROXY_FIX = True


# ADR-086: the embedded dashboard is a cross-site frame whenever the console and Superset are different sites (a console
# opened on 127.0.0.1 embedding localhost, or two registrable domains). The browser then withholds Superset's session
# cookie inside the frame, so Flask-WTF finds no CSRF session token and rejects every chart query ("Unexpected error").
# A guest request authenticates with the guest-token header, which a cross-site form cannot set without a CORS preflight
# Superset does not grant, so the header itself is the CSRF defence for those requests. Cookie sessions keep the check.
def FLASK_APP_MUTATOR(app):
    from flask import request

    header = app.config["GUEST_TOKEN_HEADER_NAME"]
    hooks = app.before_request_funcs.setdefault(None, [])
    for index, hook in enumerate(hooks):
        if getattr(hook, "__name__", "") == "csrf_protect":

            def csrf_protect_unless_guest(check=hook):
                if request.headers.get(header):
                    return None
                return check()

            hooks[index] = csrf_protect_unless_guest
            return
    raise RuntimeError("ADR-086: Flask-WTF csrf_protect hook not found; the embedded dashboard would fail cross-site")

LANGUAGES = {"en": {"flag": "us", "name": "English"}, "ar": {"flag": "sa", "name": "Arabic"}}
BABEL_DEFAULT_LOCALE = "en"

# REQ-UI-031 (ADR-020) — the Horizon look inside the embedded dashboard: the categorical scheme the provisioner names
# on every chart (ANALYTICS.colorScheme) and the theme colours Superset's own chrome uses. Values mirror
# packages/ui/src/tokens/color.ts; the dashboard surfaces come from the dashboard CSS the API provisions.
EXTRA_CATEGORICAL_COLOR_SCHEMES = [
    {
        "id": "openmapHorizon",
        "description": "OpenMap Horizon",
        "label": "OpenMap Horizon",
        "isDefault": True,
        "colors": ["#22D3EE", "#8B5CF6", "#2DD4A0", "#F5B82E", "#FB5B7A", "#38BDF8", "#A78BFA", "#F472B6", "#34D399", "#FBBF24"],
    }
]
THEME_OVERRIDES = {
    "colors": {
        "primary": {"base": "#22D3EE", "dark1": "#06B6D4", "dark2": "#0E7490", "light1": "#67E8F9", "light2": "#A5F3FC", "light3": "#CFFAFE", "light4": "#ECFEFF", "light5": "#F0FDFF"},
        "secondary": {"base": "#8B5CF6", "dark1": "#7C3AED", "dark2": "#6D28D9", "light1": "#A78BFA", "light2": "#C4B5FD", "light3": "#DDD6FE", "light4": "#EDE9FE", "light5": "#F5F3FF"},
        # ADR-085: Superset draws text in dark1 (axis labels, secondary) and dark2 (pie labels, table text, primary) and fills
        # surfaces with light1..light5. On the dark Horizon surfaces the "dark" greys are the light text colours (the
        # console's text and secondary tokens) and the "light" ones the dark surfaces; the reverse left labels invisible.
        "grayscale": {"base": "#9AA4B8", "dark1": "#C3CAD9", "dark2": "#E6EAF2", "light1": "#2A3346", "light2": "#1A2235", "light3": "#121828", "light4": "#0D1322", "light5": "#0A0F1C"},
        "error": {"base": "#FB5B7A", "dark1": "#E11D48", "dark2": "#BE123C", "light1": "#FDA4AF", "light2": "#FECDD3"},
        "warning": {"base": "#F5B82E", "dark1": "#D97706", "dark2": "#B45309", "light1": "#FCD34D", "light2": "#FDE68A"},
        "success": {"base": "#2DD4A0", "dark1": "#059669", "dark2": "#047857", "light1": "#6EE7B7", "light2": "#A7F3D0"},
    },
    "typography": {"families": {"sansSerif": "'Sora', 'Inter', system-ui, sans-serif", "monospace": "'JetBrains Mono', ui-monospace, monospace"}},
}

