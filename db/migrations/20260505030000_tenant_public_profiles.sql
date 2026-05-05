-- migrate:up

-- Tenant public profiles: an agent-friendly, SEO-friendly landing
-- page per tenant. The tenant's owner publishes a description,
-- hours, a list of services, and an FAQ; reeve renders it at
-- /p/{slug} as semantic HTML with JSON-LD (LocalBusiness +
-- FAQPage + Service entities), and exposes a plain-text summary
-- at /p/{slug}/llms.txt for AI agents that prefer the emerging
-- llms.txt convention over crawling HTML.
--
-- One profile per tenant (UNIQUE on tenant_id). The slug is
-- globally unique across reeve so a tenant's public URL is
-- stable. Slug allocation is operator-controlled but the app
-- layer normalizes input and rejects reserved words (admin,
-- api, p, signup, etc. — the full list lives in the
-- persistence layer where it is testable + extensible).
--
-- Publication is opt-in. is_published=false (default) means the
-- public page returns 404 even if the row exists; the operator
-- writes content first, then flips the toggle. This makes
-- "save without publishing yet" the natural editing flow.

CREATE TABLE tenant_public_profiles (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
    slug            TEXT NOT NULL UNIQUE,
    -- Visible-on-page content. tagline + description carry the
    -- prose; hours_text is a free-form string ("Mon-Fri 8am-5pm,
    -- Sat 9am-2pm" — a human first, schema.org openingHours later)
    -- so the operator doesn't have to wrestle with structured input
    -- at v0.
    tagline         TEXT NOT NULL DEFAULT '',
    description     TEXT NOT NULL DEFAULT '',
    hours_text      TEXT NOT NULL DEFAULT '',
    -- Services + faqs are jsonb arrays of {name, description} /
    -- {question, answer} objects. The route layer + render
    -- helpers validate the shape; the schema enforces it's an
    -- array via a simple CHECK.
    services        JSONB NOT NULL DEFAULT '[]'::jsonb
                    CHECK (jsonb_typeof(services) = 'array'),
    faqs            JSONB NOT NULL DEFAULT '[]'::jsonb
                    CHECK (jsonb_typeof(faqs) = 'array'),
    -- Contact info — pulled from tenants on render today, but
    -- captured here so an operator can override (a public phone
    -- vs the inbound-route phone, e.g.). Both nullable; rendering
    -- falls back to the tenant row when absent.
    contact_email   TEXT,
    contact_phone   TEXT,
    is_published    BOOLEAN NOT NULL DEFAULT false,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Slug case-insensitivity at the lookup layer means we lower()
-- before comparing; storing as lowercase by convention keeps the
-- index direct.
CREATE INDEX tenant_public_profiles_published_idx
    ON tenant_public_profiles(is_published)
    WHERE is_published = true;

-- RLS: standard tenant_id-scoped policy, but the public read path
-- uses the auth pool (BYPASSRLS) since the visitor has no tenant
-- context. The auth-pool query path filters is_published=true
-- application-side as defense in depth.
ALTER TABLE tenant_public_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_public_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenant_public_profiles
    USING (tenant_id = app_current_tenant_id());

-- migrate:down

DROP TABLE IF EXISTS tenant_public_profiles;
