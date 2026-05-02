\restrict dbmate

-- Dumped from database version 17.9 (Homebrew)
-- Dumped by pg_dump version 17.9 (Homebrew)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: btree_gist; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;


--
-- Name: EXTENSION btree_gist; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION btree_gist IS 'support for indexing common datatypes in GiST';


--
-- Name: citext; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;


--
-- Name: EXTENSION citext; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION citext IS 'data type for case-insensitive character strings';


--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pg_trgm IS 'text similarity measurement and index searching based on trigrams';


--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';


--
-- Name: app_current_tenant_id(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.app_current_tenant_id() RETURNS uuid
    LANGUAGE plpgsql STABLE
    AS $$
DECLARE
    v TEXT := current_setting('app.current_tenant_id', TRUE);
BEGIN
    IF v IS NULL OR v = '' THEN
        RAISE EXCEPTION 'tenant context required (app.current_tenant_id is not set)'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN v::UUID;
END;
$$;


--
-- Name: FUNCTION app_current_tenant_id(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.app_current_tenant_id() IS 'Returns the tenant_id from the current session. Raises if not set. Used by RLS policies.';


--
-- Name: events_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.events_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    RAISE EXCEPTION 'events table is append-only; UPDATE, DELETE, TRUNCATE are forbidden'
        USING ERRCODE = 'P0001';
END;
$$;


--
-- Name: set_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;


--
-- Name: update_conversation_last_message_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_conversation_last_message_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    UPDATE conversations
       SET last_message_at = NEW.created_at
     WHERE id = NEW.conversation_id;
    RETURN NEW;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: actions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.actions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    proposed_by text NOT NULL,
    action_type text NOT NULL,
    review_class text NOT NULL,
    confidence double precision NOT NULL,
    payload jsonb NOT NULL,
    rationale jsonb DEFAULT '{}'::jsonb NOT NULL,
    disposition text DEFAULT 'pending'::text NOT NULL,
    payload_final jsonb,
    operator_id uuid,
    decided_at timestamp with time zone,
    customer_id uuid,
    conversation_id uuid,
    correlation_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    shipped_at timestamp with time zone,
    external_send_id text,
    assigned_operator_id uuid,
    CONSTRAINT actions_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT actions_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'approved'::text, 'edited'::text, 'rejected'::text, 'shipped_auto'::text, 'failed'::text]))),
    CONSTRAINT actions_review_class_check CHECK ((review_class = ANY (ARRAY['routine'::text, 'standard'::text, 'sensitive'::text, 'restricted'::text])))
);

ALTER TABLE ONLY public.actions FORCE ROW LEVEL SECURITY;


--
-- Name: auth_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_type text NOT NULL,
    actor text NOT NULL,
    email public.citext,
    operator_id uuid,
    tenant_id uuid,
    correlation_id uuid,
    ip_address inet,
    user_agent text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: bookings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bookings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    resource_id uuid NOT NULL,
    service_id uuid,
    scheduled_range tstzrange NOT NULL,
    status text DEFAULT 'scheduled'::text NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    supplies text[],
    CONSTRAINT bookings_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'completed'::text, 'cancelled'::text, 'no_show'::text])))
);

ALTER TABLE ONLY public.bookings FORCE ROW LEVEL SECURITY;


--
-- Name: COLUMN bookings.supplies; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.bookings.supplies IS 'Items needed at the appointment (parts, materials). Read by Scheduler agent to plan pickup runs.';


--
-- Name: conversations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.conversations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    last_message_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    external_thread_id text,
    external_thread_vendor text,
    CONSTRAINT conversations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.conversations FORCE ROW LEVEL SECURITY;


--
-- Name: customer_addresses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customer_addresses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    line1 text NOT NULL,
    line2 text,
    city text NOT NULL,
    region text NOT NULL,
    postal_code text NOT NULL,
    country text DEFAULT 'US'::text NOT NULL,
    label text,
    geo_lat double precision,
    geo_lng double precision,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.customer_addresses FORCE ROW LEVEL SECURITY;


--
-- Name: customer_emails; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customer_emails (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    email public.citext NOT NULL,
    label text,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.customer_emails FORCE ROW LEVEL SECURITY;


--
-- Name: customer_phones; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customer_phones (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    phone_e164 text NOT NULL,
    label text,
    verified_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT customer_phones_phone_e164_check CHECK ((phone_e164 ~ '^\+[1-9][0-9]{1,14}$'::text))
);

ALTER TABLE ONLY public.customer_phones FORCE ROW LEVEL SECURITY;


--
-- Name: customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.customers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    display_name text,
    notes text,
    status text DEFAULT 'active'::text NOT NULL,
    merged_into_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT customers_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text, 'merged'::text])))
);

ALTER TABLE ONLY public.customers FORCE ROW LEVEL SECURITY;


--
-- Name: events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    event_type text NOT NULL,
    actor text NOT NULL,
    correlation_id uuid,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.events FORCE ROW LEVEL SECURITY;


--
-- Name: external_calendar_event_customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_calendar_event_customers (
    event_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.external_calendar_event_customers FORCE ROW LEVEL SECURITY;


--
-- Name: external_calendar_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_calendar_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    external_vendor text NOT NULL,
    external_calendar_id text NOT NULL,
    external_id text NOT NULL,
    summary text,
    description text,
    location text,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    is_all_day boolean DEFAULT false NOT NULL,
    organizer_email public.citext,
    attendee_emails public.citext[] DEFAULT '{}'::public.citext[] NOT NULL,
    status text DEFAULT 'confirmed'::text NOT NULL,
    vendor_updated_at timestamp with time zone,
    raw jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_calendar_events_status_check CHECK ((status = ANY (ARRAY['confirmed'::text, 'tentative'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY public.external_calendar_events FORCE ROW LEVEL SECURITY;


--
-- Name: external_invoice_header_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_invoice_header_versions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    invoice_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    doc_number text,
    customer_id uuid,
    external_customer_id text,
    txn_date date,
    due_date date,
    total_cents bigint NOT NULL,
    balance_cents bigint NOT NULL,
    status text NOT NULL,
    vendor_updated_at timestamp with time zone,
    raw jsonb,
    valid_from timestamp with time zone NOT NULL,
    valid_until timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.external_invoice_header_versions FORCE ROW LEVEL SECURITY;


--
-- Name: external_invoice_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_invoice_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    line_number integer NOT NULL,
    external_item_id text,
    external_item_name text,
    description text,
    quantity numeric(20,6),
    unit_price_cents bigint,
    amount_cents bigint NOT NULL,
    service_date date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_until timestamp with time zone
);

ALTER TABLE ONLY public.external_invoice_lines FORCE ROW LEVEL SECURITY;


--
-- Name: external_invoices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_invoices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    external_vendor text NOT NULL,
    external_id text NOT NULL,
    doc_number text,
    customer_id uuid,
    external_customer_id text,
    txn_date date,
    due_date date,
    total_cents bigint NOT NULL,
    balance_cents bigint DEFAULT 0 NOT NULL,
    status text DEFAULT 'unknown'::text NOT NULL,
    vendor_updated_at timestamp with time zone,
    raw jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_invoices_status_check CHECK ((status = ANY (ARRAY['paid'::text, 'partial'::text, 'unpaid'::text, 'void'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.external_invoices FORCE ROW LEVEL SECURITY;


--
-- Name: external_payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    external_vendor text NOT NULL,
    external_id text NOT NULL,
    customer_id uuid,
    external_customer_id text,
    amount_cents bigint NOT NULL,
    currency text NOT NULL,
    status text NOT NULL,
    description text,
    occurred_at timestamp with time zone NOT NULL,
    refunded_amount_cents bigint DEFAULT 0 NOT NULL,
    raw jsonb,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_payments_status_check CHECK ((status = ANY (ARRAY['succeeded'::text, 'pending'::text, 'failed'::text, 'refunded'::text, 'partially_refunded'::text, 'canceled'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.external_payments FORCE ROW LEVEL SECURITY;


--
-- Name: imported_external_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.imported_external_records (
    tenant_id uuid NOT NULL,
    source text NOT NULL,
    external_type text NOT NULL,
    external_id text NOT NULL,
    internal_type text NOT NULL,
    internal_id uuid NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    raw jsonb
);

ALTER TABLE ONLY public.imported_external_records FORCE ROW LEVEL SECURITY;


--
-- Name: inventory_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.inventory_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    sku text,
    on_hand integer DEFAULT 0 NOT NULL,
    default_source text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inventory_items_on_hand_check CHECK ((on_hand >= 0))
);

ALTER TABLE ONLY public.inventory_items FORCE ROW LEVEL SECURITY;


--
-- Name: invoice_lines; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invoice_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    invoice_id uuid NOT NULL,
    service_id uuid,
    description text NOT NULL,
    quantity integer DEFAULT 1 NOT NULL,
    unit_price_cents integer NOT NULL,
    line_total_cents integer GENERATED ALWAYS AS ((quantity * unit_price_cents)) STORED,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invoice_lines_quantity_check CHECK ((quantity > 0)),
    CONSTRAINT invoice_lines_unit_price_cents_check CHECK ((unit_price_cents >= 0))
);

ALTER TABLE ONLY public.invoice_lines FORCE ROW LEVEL SECURITY;


--
-- Name: invoices; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.invoices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    booking_id uuid,
    invoice_number text,
    amount_cents integer NOT NULL,
    paid_cents integer DEFAULT 0 NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    issued_at timestamp with time zone,
    due_at timestamp with time zone,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT invoices_amount_cents_check CHECK ((amount_cents >= 0)),
    CONSTRAINT invoices_check CHECK (((paid_cents >= 0) AND (paid_cents <= amount_cents))),
    CONSTRAINT invoices_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'sent'::text, 'partial'::text, 'paid'::text, 'void'::text])))
);

ALTER TABLE ONLY public.invoices FORCE ROW LEVEL SECURITY;


--
-- Name: magic_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.magic_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email public.citext NOT NULL,
    token_hash bytea NOT NULL,
    purpose text NOT NULL,
    pending_signup_payload jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    redeemed_at timestamp with time zone,
    created_ip inet,
    redeemed_ip inet,
    CONSTRAINT magic_links_purpose_check CHECK ((purpose = ANY (ARRAY['signup'::text, 'login'::text])))
);


--
-- Name: messages; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.messages (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    direction text NOT NULL,
    channel text NOT NULL,
    body text,
    voice_recording_url text,
    author_operator_id uuid,
    action_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    external_id text,
    external_vendor text,
    subject text,
    body_html text,
    in_reply_to_external_id text,
    received_at timestamp with time zone,
    CONSTRAINT messages_channel_check CHECK ((channel = ANY (ARRAY['sms'::text, 'voice'::text, 'email'::text, 'web'::text, 'system'::text]))),
    CONSTRAINT messages_direction_check CHECK ((direction = ANY (ARRAY['inbound'::text, 'outbound'::text])))
);

ALTER TABLE ONLY public.messages FORCE ROW LEVEL SECURITY;


--
-- Name: oauth_pending_states; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.oauth_pending_states (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    operator_id uuid NOT NULL,
    vendor text NOT NULL,
    state_hash bytea NOT NULL,
    redirect_uri text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    redeemed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.oauth_pending_states FORCE ROW LEVEL SECURITY;


--
-- Name: operator_chat_turns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_chat_turns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    operator_id uuid NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    action_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT operator_chat_turns_role_check CHECK ((role = ANY (ARRAY['operator'::text, 'agent'::text, 'system'::text])))
);

ALTER TABLE ONLY public.operator_chat_turns FORCE ROW LEVEL SECURITY;


--
-- Name: operator_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    operator_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    revoked_reason text,
    created_ip inet,
    user_agent text
);

ALTER TABLE ONLY public.operator_sessions FORCE ROW LEVEL SECURITY;


--
-- Name: operators; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operators (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    email public.citext NOT NULL,
    display_name text NOT NULL,
    status text DEFAULT 'invited'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    role text DEFAULT 'owner'::text NOT NULL,
    skill_profile jsonb,
    invited_by uuid,
    invited_at timestamp with time zone,
    joined_at timestamp with time zone,
    CONSTRAINT operators_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'journeyman'::text, 'apprentice'::text, 'bookkeeper'::text, 'read_only'::text]))),
    CONSTRAINT operators_status_check CHECK ((status = ANY (ARRAY['active'::text, 'invited'::text, 'suspended'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.operators FORCE ROW LEVEL SECURITY;


--
-- Name: payments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.payments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    invoice_id uuid,
    customer_id uuid NOT NULL,
    amount_cents integer NOT NULL,
    currency text DEFAULT 'USD'::text NOT NULL,
    method text NOT NULL,
    stripe_payment_intent_id text,
    stripe_charge_id text,
    status text DEFAULT 'pending'::text NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT payments_amount_cents_check CHECK ((amount_cents > 0)),
    CONSTRAINT payments_method_check CHECK ((method = ANY (ARRAY['stripe_card'::text, 'stripe_ach'::text, 'cash'::text, 'check'::text, 'other'::text]))),
    CONSTRAINT payments_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text, 'refunded'::text])))
);

ALTER TABLE ONLY public.payments FORCE ROW LEVEL SECURITY;


--
-- Name: pricing_models; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.pricing_models (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    currency character(3) NOT NULL,
    entries jsonb NOT NULL,
    notes text,
    source_action_id uuid,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    valid_until timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pricing_models_currency_shape CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT pricing_models_validity_order CHECK (((valid_until IS NULL) OR (valid_until > valid_from)))
);

ALTER TABLE ONLY public.pricing_models FORCE ROW LEVEL SECURITY;


--
-- Name: resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    operator_id uuid,
    kind text DEFAULT 'person'::text NOT NULL,
    timezone text,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT resources_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'vehicle'::text, 'asset'::text, 'other'::text]))),
    CONSTRAINT resources_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.resources FORCE ROW LEVEL SECURITY;


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version character varying NOT NULL
);


--
-- Name: service_pricing_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_pricing_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    service_id uuid,
    name text NOT NULL,
    predicate jsonb NOT NULL,
    adjustment jsonb NOT NULL,
    priority integer DEFAULT 100 NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT service_pricing_rules_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.service_pricing_rules FORCE ROW LEVEL SECURITY;


--
-- Name: services; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.services (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    description text,
    default_price_cents integer DEFAULT 0 NOT NULL,
    duration_minutes integer,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT services_default_price_cents_check CHECK ((default_price_cents >= 0)),
    CONSTRAINT services_duration_minutes_check CHECK (((duration_minutes IS NULL) OR (duration_minutes > 0))),
    CONSTRAINT services_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.services FORCE ROW LEVEL SECURITY;


--
-- Name: signet_vault_stub; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.signet_vault_stub (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    vendor text NOT NULL,
    credential_key text NOT NULL,
    ciphertext bytea NOT NULL,
    iv bytea NOT NULL,
    auth_tag bytea NOT NULL,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.signet_vault_stub FORCE ROW LEVEL SECURITY;


--
-- Name: tenant_morning_summaries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_morning_summaries (
    tenant_id uuid NOT NULL,
    local_date date NOT NULL,
    sent_at timestamp with time zone DEFAULT now() NOT NULL,
    body_text text NOT NULL,
    sent_to_email text,
    chat_turn_id uuid,
    metrics jsonb DEFAULT '{}'::jsonb NOT NULL
);

ALTER TABLE ONLY public.tenant_morning_summaries FORCE ROW LEVEL SECURITY;


--
-- Name: tenant_onboarding_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_onboarding_state (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    current_step smallint DEFAULT 1 NOT NULL,
    step_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    completed_steps integer[] DEFAULT ARRAY[]::integer[] NOT NULL,
    completed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_onboarding_state_current_step_check CHECK (((current_step >= 1) AND (current_step <= 8)))
);

ALTER TABLE ONLY public.tenant_onboarding_state FORCE ROW LEVEL SECURITY;


--
-- Name: tenant_policies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_policies (
    tenant_id uuid NOT NULL,
    key text NOT NULL,
    value jsonb NOT NULL,
    set_by_action_id uuid,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    notes text
);

ALTER TABLE ONLY public.tenant_policies FORCE ROW LEVEL SECURITY;


--
-- Name: tenant_polling_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_polling_state (
    tenant_id uuid NOT NULL,
    vendor text NOT NULL,
    channel text NOT NULL,
    cursor text,
    last_polled_at timestamp with time zone,
    last_error text,
    last_error_at timestamp with time zone,
    consecutive_errors integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.tenant_polling_state FORCE ROW LEVEL SECURITY;


--
-- Name: tenants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    timezone text DEFAULT 'America/Chicago'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    voice_mode text DEFAULT 'voicemail'::text NOT NULL,
    CONSTRAINT tenants_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'suspended'::text, 'archived'::text]))),
    CONSTRAINT tenants_voice_mode_check CHECK ((voice_mode = ANY (ARRAY['voicemail'::text, 'live'::text])))
);

ALTER TABLE ONLY public.tenants FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE tenants; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tenants IS 'One row per tenant business. Tenants table itself is RLS-protected by id rather than tenant_id.';


--
-- Name: vendors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vendors (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    name text NOT NULL,
    notes text,
    contact_phone_e164 text,
    contact_email public.citext,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT vendors_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text])))
);

ALTER TABLE ONLY public.vendors FORCE ROW LEVEL SECURITY;


--
-- Name: voice_calls; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.voice_calls (
    tenant_id uuid NOT NULL,
    external_call_id text NOT NULL,
    external_vendor text DEFAULT 'telnyx'::text NOT NULL,
    call_control_id text NOT NULL,
    customer_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    from_number text NOT NULL,
    to_number text NOT NULL,
    answered_at timestamp with time zone,
    recording_saved_at timestamp with time zone,
    transcribed_at timestamp with time zone,
    recording_object_key text,
    recording_format text,
    recording_duration_seconds integer,
    message_id uuid,
    initiated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.voice_calls FORCE ROW LEVEL SECURITY;


--
-- Name: actions actions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_pkey PRIMARY KEY (id);


--
-- Name: auth_events auth_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_events
    ADD CONSTRAINT auth_events_pkey PRIMARY KEY (id);


--
-- Name: bookings bookings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_pkey PRIMARY KEY (id);


--
-- Name: bookings bookings_tenant_id_resource_id_scheduled_range_excl; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_tenant_id_resource_id_scheduled_range_excl EXCLUDE USING gist (tenant_id WITH =, resource_id WITH =, scheduled_range WITH &&) WHERE ((status = 'scheduled'::text));


--
-- Name: conversations conversations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_pkey PRIMARY KEY (id);


--
-- Name: customer_addresses customer_addresses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_pkey PRIMARY KEY (id);


--
-- Name: customer_emails customer_emails_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_emails
    ADD CONSTRAINT customer_emails_pkey PRIMARY KEY (id);


--
-- Name: customer_emails customer_emails_tenant_id_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_emails
    ADD CONSTRAINT customer_emails_tenant_id_email_key UNIQUE (tenant_id, email);


--
-- Name: customer_phones customer_phones_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_phones
    ADD CONSTRAINT customer_phones_pkey PRIMARY KEY (id);


--
-- Name: customer_phones customer_phones_tenant_id_phone_e164_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_phones
    ADD CONSTRAINT customer_phones_tenant_id_phone_e164_key UNIQUE (tenant_id, phone_e164);


--
-- Name: customers customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_pkey PRIMARY KEY (id);


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (id);


--
-- Name: external_calendar_event_customers external_calendar_event_customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_event_customers
    ADD CONSTRAINT external_calendar_event_customers_pkey PRIMARY KEY (event_id, customer_id);


--
-- Name: external_calendar_events external_calendar_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_events
    ADD CONSTRAINT external_calendar_events_pkey PRIMARY KEY (id);


--
-- Name: external_invoice_header_versions external_invoice_header_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_header_versions
    ADD CONSTRAINT external_invoice_header_versions_pkey PRIMARY KEY (id);


--
-- Name: external_invoice_lines external_invoice_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_lines
    ADD CONSTRAINT external_invoice_lines_pkey PRIMARY KEY (id);


--
-- Name: external_invoices external_invoices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoices
    ADD CONSTRAINT external_invoices_pkey PRIMARY KEY (id);


--
-- Name: external_payments external_payments_currency_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.external_payments
    ADD CONSTRAINT external_payments_currency_shape CHECK ((currency ~ '^[A-Za-z]{3}$'::text)) NOT VALID;


--
-- Name: external_payments external_payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_payments
    ADD CONSTRAINT external_payments_pkey PRIMARY KEY (id);


--
-- Name: imported_external_records imported_external_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.imported_external_records
    ADD CONSTRAINT imported_external_records_pkey PRIMARY KEY (tenant_id, source, external_type, external_id);


--
-- Name: inventory_items inventory_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_pkey PRIMARY KEY (id);


--
-- Name: inventory_items inventory_items_tenant_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_tenant_id_name_key UNIQUE (tenant_id, name);


--
-- Name: invoice_lines invoice_lines_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_lines
    ADD CONSTRAINT invoice_lines_pkey PRIMARY KEY (id);


--
-- Name: invoices invoices_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_pkey PRIMARY KEY (id);


--
-- Name: magic_links magic_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magic_links
    ADD CONSTRAINT magic_links_pkey PRIMARY KEY (id);


--
-- Name: magic_links magic_links_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.magic_links
    ADD CONSTRAINT magic_links_token_hash_key UNIQUE (token_hash);


--
-- Name: messages messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);


--
-- Name: oauth_pending_states oauth_pending_states_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_pending_states
    ADD CONSTRAINT oauth_pending_states_pkey PRIMARY KEY (id);


--
-- Name: oauth_pending_states oauth_pending_states_state_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_pending_states
    ADD CONSTRAINT oauth_pending_states_state_hash_key UNIQUE (state_hash);


--
-- Name: operator_chat_turns operator_chat_turns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_chat_turns
    ADD CONSTRAINT operator_chat_turns_pkey PRIMARY KEY (id);


--
-- Name: operator_sessions operator_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_sessions
    ADD CONSTRAINT operator_sessions_pkey PRIMARY KEY (id);


--
-- Name: operator_sessions operator_sessions_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_sessions
    ADD CONSTRAINT operator_sessions_token_hash_key UNIQUE (token_hash);


--
-- Name: operators operators_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operators
    ADD CONSTRAINT operators_pkey PRIMARY KEY (id);


--
-- Name: payments payments_currency_shape; Type: CHECK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE public.payments
    ADD CONSTRAINT payments_currency_shape CHECK ((currency ~ '^[A-Z]{3}$'::text)) NOT VALID;


--
-- Name: payments payments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_pkey PRIMARY KEY (id);


--
-- Name: pricing_models pricing_models_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pricing_models
    ADD CONSTRAINT pricing_models_pkey PRIMARY KEY (id);


--
-- Name: resources resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: service_pricing_rules service_pricing_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_pricing_rules
    ADD CONSTRAINT service_pricing_rules_pkey PRIMARY KEY (id);


--
-- Name: services services_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services
    ADD CONSTRAINT services_pkey PRIMARY KEY (id);


--
-- Name: signet_vault_stub signet_vault_stub_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signet_vault_stub
    ADD CONSTRAINT signet_vault_stub_pkey PRIMARY KEY (id);


--
-- Name: signet_vault_stub signet_vault_stub_tenant_id_vendor_credential_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signet_vault_stub
    ADD CONSTRAINT signet_vault_stub_tenant_id_vendor_credential_key_key UNIQUE (tenant_id, vendor, credential_key);


--
-- Name: tenant_morning_summaries tenant_morning_summaries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_morning_summaries
    ADD CONSTRAINT tenant_morning_summaries_pkey PRIMARY KEY (tenant_id, local_date);


--
-- Name: tenant_onboarding_state tenant_onboarding_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_onboarding_state
    ADD CONSTRAINT tenant_onboarding_state_pkey PRIMARY KEY (id);


--
-- Name: tenant_onboarding_state tenant_onboarding_state_tenant_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_onboarding_state
    ADD CONSTRAINT tenant_onboarding_state_tenant_id_key UNIQUE (tenant_id);


--
-- Name: tenant_policies tenant_policies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_policies
    ADD CONSTRAINT tenant_policies_pkey PRIMARY KEY (tenant_id, key);


--
-- Name: tenant_polling_state tenant_polling_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_polling_state
    ADD CONSTRAINT tenant_polling_state_pkey PRIMARY KEY (tenant_id, vendor, channel);


--
-- Name: tenants tenants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);


--
-- Name: vendors vendors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendors
    ADD CONSTRAINT vendors_pkey PRIMARY KEY (id);


--
-- Name: voice_calls voice_calls_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_calls
    ADD CONSTRAINT voice_calls_pkey PRIMARY KEY (tenant_id, external_call_id);


--
-- Name: actions_assigned_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_assigned_operator_idx ON public.actions USING btree (tenant_id, assigned_operator_id) WHERE (assigned_operator_id IS NOT NULL);


--
-- Name: actions_correlation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_correlation_idx ON public.actions USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: actions_shippable_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_shippable_idx ON public.actions USING btree (tenant_id, created_at) WHERE ((disposition = ANY (ARRAY['approved'::text, 'edited'::text])) AND (shipped_at IS NULL));


--
-- Name: actions_tenant_disposition_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_tenant_disposition_idx ON public.actions USING btree (tenant_id, disposition, created_at DESC);


--
-- Name: actions_tenant_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_tenant_pending_idx ON public.actions USING btree (tenant_id, created_at DESC) WHERE (disposition = 'pending'::text);


--
-- Name: auth_events_correlation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_events_correlation_idx ON public.auth_events USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: auth_events_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_events_email_idx ON public.auth_events USING btree (email, occurred_at DESC) WHERE (email IS NOT NULL);


--
-- Name: auth_events_event_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_events_event_type_idx ON public.auth_events USING btree (event_type, occurred_at DESC);


--
-- Name: auth_events_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_events_operator_idx ON public.auth_events USING btree (operator_id, occurred_at DESC) WHERE (operator_id IS NOT NULL);


--
-- Name: bookings_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_customer_idx ON public.bookings USING btree (customer_id);


--
-- Name: bookings_scheduled_range_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_scheduled_range_idx ON public.bookings USING gist (scheduled_range);


--
-- Name: bookings_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_status_idx ON public.bookings USING btree (tenant_id, status);


--
-- Name: bookings_tenant_resource_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bookings_tenant_resource_idx ON public.bookings USING btree (tenant_id, resource_id);


--
-- Name: conversations_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX conversations_customer_idx ON public.conversations USING btree (customer_id);


--
-- Name: conversations_external_thread_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX conversations_external_thread_unique ON public.conversations USING btree (tenant_id, external_thread_vendor, external_thread_id) WHERE (external_thread_id IS NOT NULL);


--
-- Name: conversations_last_message_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX conversations_last_message_idx ON public.conversations USING btree (tenant_id, last_message_at DESC);


--
-- Name: customer_addresses_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customer_addresses_customer_idx ON public.customer_addresses USING btree (customer_id);


--
-- Name: customer_emails_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customer_emails_customer_idx ON public.customer_emails USING btree (customer_id);


--
-- Name: customer_emails_tenant_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customer_emails_tenant_email_idx ON public.customer_emails USING btree (tenant_id, email);


--
-- Name: customer_phones_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customer_phones_customer_idx ON public.customer_phones USING btree (customer_id);


--
-- Name: customer_phones_tenant_phone_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customer_phones_tenant_phone_idx ON public.customer_phones USING btree (tenant_id, phone_e164);


--
-- Name: customers_display_name_trgm; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customers_display_name_trgm ON public.customers USING gin (display_name public.gin_trgm_ops);


--
-- Name: customers_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX customers_tenant_idx ON public.customers USING btree (tenant_id);


--
-- Name: events_correlation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_correlation_idx ON public.events USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: events_event_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_event_type_idx ON public.events USING btree (tenant_id, event_type, occurred_at DESC);


--
-- Name: events_payload_action_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_payload_action_id_idx ON public.events USING btree (((payload ->> 'action_id'::text))) WHERE (payload ? 'action_id'::text);


--
-- Name: events_tenant_occurred_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_tenant_occurred_idx ON public.events USING btree (tenant_id, occurred_at DESC);


--
-- Name: external_calendar_event_customers_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_calendar_event_customers_customer_idx ON public.external_calendar_event_customers USING btree (tenant_id, customer_id);


--
-- Name: external_calendar_events_attendees_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_calendar_events_attendees_idx ON public.external_calendar_events USING gin (attendee_emails);


--
-- Name: external_calendar_events_external_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX external_calendar_events_external_unique ON public.external_calendar_events USING btree (tenant_id, external_vendor, external_calendar_id, external_id);


--
-- Name: external_calendar_events_tenant_starts_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_calendar_events_tenant_starts_idx ON public.external_calendar_events USING btree (tenant_id, starts_at);


--
-- Name: external_invoice_header_versions_invoice_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoice_header_versions_invoice_idx ON public.external_invoice_header_versions USING btree (invoice_id, valid_from DESC);


--
-- Name: external_invoice_header_versions_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoice_header_versions_tenant_idx ON public.external_invoice_header_versions USING btree (tenant_id, valid_from DESC);


--
-- Name: external_invoice_lines_invoice_line_current_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX external_invoice_lines_invoice_line_current_unique ON public.external_invoice_lines USING btree (invoice_id, line_number) WHERE (valid_until IS NULL);


--
-- Name: external_invoice_lines_invoice_validity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoice_lines_invoice_validity_idx ON public.external_invoice_lines USING btree (invoice_id, valid_from DESC);


--
-- Name: external_invoice_lines_tenant_item_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoice_lines_tenant_item_idx ON public.external_invoice_lines USING btree (tenant_id, external_item_name) WHERE ((valid_until IS NULL) AND (external_item_name IS NOT NULL));


--
-- Name: external_invoices_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoices_customer_idx ON public.external_invoices USING btree (tenant_id, customer_id) WHERE (customer_id IS NOT NULL);


--
-- Name: external_invoices_external_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoices_external_customer_idx ON public.external_invoices USING btree (tenant_id, external_vendor, external_customer_id) WHERE (external_customer_id IS NOT NULL);


--
-- Name: external_invoices_external_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX external_invoices_external_unique ON public.external_invoices USING btree (tenant_id, external_vendor, external_id);


--
-- Name: external_invoices_tenant_txn_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_invoices_tenant_txn_idx ON public.external_invoices USING btree (tenant_id, txn_date DESC);


--
-- Name: external_payments_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_payments_customer_idx ON public.external_payments USING btree (tenant_id, customer_id, occurred_at DESC) WHERE ((valid_until IS NULL) AND (customer_id IS NOT NULL));


--
-- Name: external_payments_external_current_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX external_payments_external_current_unique ON public.external_payments USING btree (tenant_id, external_vendor, external_id) WHERE (valid_until IS NULL);


--
-- Name: external_payments_external_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_payments_external_customer_idx ON public.external_payments USING btree (tenant_id, external_vendor, external_customer_id) WHERE ((valid_until IS NULL) AND (external_customer_id IS NOT NULL));


--
-- Name: external_payments_validity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX external_payments_validity_idx ON public.external_payments USING btree (tenant_id, external_vendor, external_id, valid_from DESC);


--
-- Name: imported_external_records_internal_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX imported_external_records_internal_idx ON public.imported_external_records USING btree (tenant_id, internal_type, internal_id);


--
-- Name: inventory_items_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inventory_items_tenant_idx ON public.inventory_items USING btree (tenant_id);


--
-- Name: inventory_items_tenant_name_lower_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX inventory_items_tenant_name_lower_idx ON public.inventory_items USING btree (tenant_id, lower(name));


--
-- Name: invoice_lines_invoice_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invoice_lines_invoice_idx ON public.invoice_lines USING btree (invoice_id);


--
-- Name: invoices_outstanding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invoices_outstanding_idx ON public.invoices USING btree (tenant_id, status) WHERE (status = ANY (ARRAY['sent'::text, 'partial'::text]));


--
-- Name: invoices_tenant_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX invoices_tenant_customer_idx ON public.invoices USING btree (tenant_id, customer_id);


--
-- Name: magic_links_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX magic_links_email_idx ON public.magic_links USING btree (email, created_at DESC);


--
-- Name: magic_links_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX magic_links_expires_idx ON public.magic_links USING btree (expires_at) WHERE (redeemed_at IS NULL);


--
-- Name: magic_links_unredeemed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX magic_links_unredeemed_idx ON public.magic_links USING btree (token_hash) WHERE (redeemed_at IS NULL);


--
-- Name: messages_conversation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_conversation_idx ON public.messages USING btree (conversation_id, created_at);


--
-- Name: messages_external_id_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX messages_external_id_unique ON public.messages USING btree (tenant_id, external_vendor, external_id) WHERE (external_id IS NOT NULL);


--
-- Name: messages_needs_draft_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_needs_draft_idx ON public.messages USING btree (created_at) WHERE ((direction = 'inbound'::text) AND (action_id IS NULL) AND (channel = ANY (ARRAY['email'::text, 'sms'::text, 'voice'::text])));


--
-- Name: messages_tenant_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX messages_tenant_created_idx ON public.messages USING btree (tenant_id, created_at DESC);


--
-- Name: oauth_pending_states_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_pending_states_operator_idx ON public.oauth_pending_states USING btree (operator_id, created_at DESC);


--
-- Name: oauth_pending_states_unredeemed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX oauth_pending_states_unredeemed_idx ON public.oauth_pending_states USING btree (state_hash) WHERE (redeemed_at IS NULL);


--
-- Name: operator_chat_turns_tenant_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_chat_turns_tenant_operator_idx ON public.operator_chat_turns USING btree (tenant_id, operator_id, created_at DESC);


--
-- Name: operator_sessions_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_sessions_active_idx ON public.operator_sessions USING btree (token_hash) WHERE (revoked_at IS NULL);


--
-- Name: operator_sessions_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_sessions_operator_idx ON public.operator_sessions USING btree (operator_id);


--
-- Name: operators_email_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX operators_email_unique ON public.operators USING btree (email);


--
-- Name: operators_one_owner_per_tenant; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX operators_one_owner_per_tenant ON public.operators USING btree (tenant_id) WHERE (role = 'owner'::text);


--
-- Name: operators_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operators_tenant_idx ON public.operators USING btree (tenant_id);


--
-- Name: operators_tenant_role_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operators_tenant_role_idx ON public.operators USING btree (tenant_id, role);


--
-- Name: payments_stripe_pi_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX payments_stripe_pi_unique ON public.payments USING btree (stripe_payment_intent_id) WHERE (stripe_payment_intent_id IS NOT NULL);


--
-- Name: payments_tenant_invoice_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX payments_tenant_invoice_idx ON public.payments USING btree (tenant_id, invoice_id);


--
-- Name: pricing_models_active_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX pricing_models_active_uq ON public.pricing_models USING btree (tenant_id, currency) WHERE (valid_until IS NULL);


--
-- Name: pricing_models_source_action_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pricing_models_source_action_idx ON public.pricing_models USING btree (source_action_id) WHERE (source_action_id IS NOT NULL);


--
-- Name: pricing_models_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX pricing_models_tenant_idx ON public.pricing_models USING btree (tenant_id);


--
-- Name: resources_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX resources_operator_idx ON public.resources USING btree (operator_id) WHERE (operator_id IS NOT NULL);


--
-- Name: resources_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX resources_tenant_idx ON public.resources USING btree (tenant_id);


--
-- Name: service_pricing_rules_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX service_pricing_rules_tenant_idx ON public.service_pricing_rules USING btree (tenant_id);


--
-- Name: services_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX services_tenant_idx ON public.services USING btree (tenant_id);


--
-- Name: signet_vault_stub_tenant_vendor_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX signet_vault_stub_tenant_vendor_idx ON public.signet_vault_stub USING btree (tenant_id, vendor);


--
-- Name: tenant_morning_summaries_sent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_morning_summaries_sent_idx ON public.tenant_morning_summaries USING btree (tenant_id, sent_at DESC);


--
-- Name: tenant_onboarding_state_incomplete_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_onboarding_state_incomplete_idx ON public.tenant_onboarding_state USING btree (tenant_id) WHERE (completed_at IS NULL);


--
-- Name: tenant_onboarding_state_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_onboarding_state_tenant_idx ON public.tenant_onboarding_state USING btree (tenant_id);


--
-- Name: tenant_policies_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_policies_tenant_idx ON public.tenant_policies USING btree (tenant_id);


--
-- Name: vendors_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vendors_tenant_idx ON public.vendors USING btree (tenant_id);


--
-- Name: voice_calls_conversation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX voice_calls_conversation_idx ON public.voice_calls USING btree (tenant_id, conversation_id);


--
-- Name: voice_calls_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX voice_calls_customer_idx ON public.voice_calls USING btree (tenant_id, customer_id);


--
-- Name: actions actions_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER actions_set_updated_at BEFORE UPDATE ON public.actions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: auth_events auth_events_no_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER auth_events_no_delete BEFORE DELETE ON public.auth_events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: auth_events auth_events_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER auth_events_no_truncate BEFORE TRUNCATE ON public.auth_events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: auth_events auth_events_no_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER auth_events_no_update BEFORE UPDATE ON public.auth_events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: bookings bookings_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bookings_set_updated_at BEFORE UPDATE ON public.bookings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: customers customers_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER customers_set_updated_at BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: events events_no_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER events_no_delete BEFORE DELETE ON public.events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: events events_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER events_no_truncate BEFORE TRUNCATE ON public.events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: events events_no_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER events_no_update BEFORE UPDATE ON public.events FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: external_calendar_events external_calendar_events_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER external_calendar_events_set_updated_at BEFORE UPDATE ON public.external_calendar_events FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: external_invoices external_invoices_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER external_invoices_set_updated_at BEFORE UPDATE ON public.external_invoices FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: inventory_items inventory_items_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER inventory_items_set_updated_at BEFORE UPDATE ON public.inventory_items FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: invoices invoices_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER invoices_set_updated_at BEFORE UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: messages messages_update_conversation_last_message_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER messages_update_conversation_last_message_at AFTER INSERT ON public.messages FOR EACH ROW EXECUTE FUNCTION public.update_conversation_last_message_at();


--
-- Name: operator_chat_turns operator_chat_turns_no_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER operator_chat_turns_no_delete BEFORE DELETE ON public.operator_chat_turns FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: operator_chat_turns operator_chat_turns_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER operator_chat_turns_no_truncate BEFORE TRUNCATE ON public.operator_chat_turns FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: operator_chat_turns operator_chat_turns_no_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER operator_chat_turns_no_update BEFORE UPDATE ON public.operator_chat_turns FOR EACH STATEMENT EXECUTE FUNCTION public.events_append_only();


--
-- Name: operators operators_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER operators_set_updated_at BEFORE UPDATE ON public.operators FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: payments payments_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER payments_set_updated_at BEFORE UPDATE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: resources resources_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER resources_set_updated_at BEFORE UPDATE ON public.resources FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: service_pricing_rules service_pricing_rules_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER service_pricing_rules_set_updated_at BEFORE UPDATE ON public.service_pricing_rules FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: services services_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER services_set_updated_at BEFORE UPDATE ON public.services FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: signet_vault_stub signet_vault_stub_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER signet_vault_stub_set_updated_at BEFORE UPDATE ON public.signet_vault_stub FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: tenant_onboarding_state tenant_onboarding_state_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tenant_onboarding_state_set_updated_at BEFORE UPDATE ON public.tenant_onboarding_state FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: tenant_polling_state tenant_polling_state_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tenant_polling_state_set_updated_at BEFORE UPDATE ON public.tenant_polling_state FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: tenants tenants_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tenants_set_updated_at BEFORE UPDATE ON public.tenants FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: vendors vendors_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER vendors_set_updated_at BEFORE UPDATE ON public.vendors FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: voice_calls voice_calls_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER voice_calls_set_updated_at BEFORE UPDATE ON public.voice_calls FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: actions actions_assigned_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_assigned_operator_id_fkey FOREIGN KEY (assigned_operator_id) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: actions actions_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE SET NULL NOT VALID;


--
-- Name: actions actions_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL NOT VALID;


--
-- Name: actions actions_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE SET NULL NOT VALID;


--
-- Name: actions actions_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: auth_events auth_events_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_events
    ADD CONSTRAINT auth_events_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id);


--
-- Name: auth_events auth_events_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_events
    ADD CONSTRAINT auth_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id);


--
-- Name: bookings bookings_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT;


--
-- Name: bookings bookings_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_resource_id_fkey FOREIGN KEY (resource_id) REFERENCES public.resources(id) ON DELETE RESTRICT;


--
-- Name: bookings bookings_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON DELETE SET NULL;


--
-- Name: bookings bookings_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bookings
    ADD CONSTRAINT bookings_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: conversations conversations_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: conversations conversations_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.conversations
    ADD CONSTRAINT conversations_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: customer_addresses customer_addresses_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: customer_addresses customer_addresses_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_addresses
    ADD CONSTRAINT customer_addresses_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: customer_emails customer_emails_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_emails
    ADD CONSTRAINT customer_emails_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: customer_emails customer_emails_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_emails
    ADD CONSTRAINT customer_emails_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: customer_phones customer_phones_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_phones
    ADD CONSTRAINT customer_phones_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: customer_phones customer_phones_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customer_phones
    ADD CONSTRAINT customer_phones_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: customers customers_merged_into_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_merged_into_id_fkey FOREIGN KEY (merged_into_id) REFERENCES public.customers(id);


--
-- Name: customers customers_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.customers
    ADD CONSTRAINT customers_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: events events_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events
    ADD CONSTRAINT events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_calendar_event_customers external_calendar_event_customers_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_event_customers
    ADD CONSTRAINT external_calendar_event_customers_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: external_calendar_event_customers external_calendar_event_customers_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_event_customers
    ADD CONSTRAINT external_calendar_event_customers_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.external_calendar_events(id) ON DELETE CASCADE;


--
-- Name: external_calendar_event_customers external_calendar_event_customers_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_event_customers
    ADD CONSTRAINT external_calendar_event_customers_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_calendar_events external_calendar_events_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_calendar_events
    ADD CONSTRAINT external_calendar_events_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_invoice_header_versions external_invoice_header_versions_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_header_versions
    ADD CONSTRAINT external_invoice_header_versions_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.external_invoices(id) ON DELETE CASCADE;


--
-- Name: external_invoice_header_versions external_invoice_header_versions_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_header_versions
    ADD CONSTRAINT external_invoice_header_versions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_invoice_lines external_invoice_lines_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_lines
    ADD CONSTRAINT external_invoice_lines_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.external_invoices(id) ON DELETE CASCADE;


--
-- Name: external_invoice_lines external_invoice_lines_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoice_lines
    ADD CONSTRAINT external_invoice_lines_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_invoices external_invoices_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoices
    ADD CONSTRAINT external_invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


--
-- Name: external_invoices external_invoices_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_invoices
    ADD CONSTRAINT external_invoices_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: external_payments external_payments_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_payments
    ADD CONSTRAINT external_payments_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


--
-- Name: external_payments external_payments_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_payments
    ADD CONSTRAINT external_payments_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: imported_external_records imported_external_records_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.imported_external_records
    ADD CONSTRAINT imported_external_records_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: inventory_items inventory_items_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.inventory_items
    ADD CONSTRAINT inventory_items_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: invoice_lines invoice_lines_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_lines
    ADD CONSTRAINT invoice_lines_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE CASCADE;


--
-- Name: invoice_lines invoice_lines_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_lines
    ADD CONSTRAINT invoice_lines_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON DELETE SET NULL;


--
-- Name: invoice_lines invoice_lines_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoice_lines
    ADD CONSTRAINT invoice_lines_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: invoices invoices_booking_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_booking_id_fkey FOREIGN KEY (booking_id) REFERENCES public.bookings(id) ON DELETE SET NULL;


--
-- Name: invoices invoices_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT;


--
-- Name: invoices invoices_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.invoices
    ADD CONSTRAINT invoices_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: messages messages_action_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_action_fk FOREIGN KEY (action_id) REFERENCES public.actions(id) ON DELETE SET NULL NOT VALID;


--
-- Name: messages messages_author_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_author_operator_id_fkey FOREIGN KEY (author_operator_id) REFERENCES public.operators(id) ON DELETE SET NULL NOT VALID;


--
-- Name: messages messages_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: messages messages_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: messages messages_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: oauth_pending_states oauth_pending_states_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_pending_states
    ADD CONSTRAINT oauth_pending_states_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: oauth_pending_states oauth_pending_states_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.oauth_pending_states
    ADD CONSTRAINT oauth_pending_states_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operator_chat_turns operator_chat_turns_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_chat_turns
    ADD CONSTRAINT operator_chat_turns_action_id_fkey FOREIGN KEY (action_id) REFERENCES public.actions(id) ON DELETE SET NULL;


--
-- Name: operator_chat_turns operator_chat_turns_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_chat_turns
    ADD CONSTRAINT operator_chat_turns_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: operator_chat_turns operator_chat_turns_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_chat_turns
    ADD CONSTRAINT operator_chat_turns_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operator_sessions operator_sessions_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_sessions
    ADD CONSTRAINT operator_sessions_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: operator_sessions operator_sessions_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_sessions
    ADD CONSTRAINT operator_sessions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operators operators_invited_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operators
    ADD CONSTRAINT operators_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: operators operators_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operators
    ADD CONSTRAINT operators_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE RESTRICT;


--
-- Name: payments payments_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE RESTRICT;


--
-- Name: payments payments_invoice_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_invoice_id_fkey FOREIGN KEY (invoice_id) REFERENCES public.invoices(id) ON DELETE RESTRICT;


--
-- Name: payments payments_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.payments
    ADD CONSTRAINT payments_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: pricing_models pricing_models_source_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pricing_models
    ADD CONSTRAINT pricing_models_source_action_id_fkey FOREIGN KEY (source_action_id) REFERENCES public.actions(id) ON DELETE SET NULL NOT VALID;


--
-- Name: pricing_models pricing_models_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.pricing_models
    ADD CONSTRAINT pricing_models_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE NOT VALID;


--
-- Name: resources resources_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: resources resources_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.resources
    ADD CONSTRAINT resources_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: service_pricing_rules service_pricing_rules_service_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_pricing_rules
    ADD CONSTRAINT service_pricing_rules_service_id_fkey FOREIGN KEY (service_id) REFERENCES public.services(id) ON DELETE CASCADE;


--
-- Name: service_pricing_rules service_pricing_rules_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_pricing_rules
    ADD CONSTRAINT service_pricing_rules_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: services services_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.services
    ADD CONSTRAINT services_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: signet_vault_stub signet_vault_stub_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.signet_vault_stub
    ADD CONSTRAINT signet_vault_stub_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenant_morning_summaries tenant_morning_summaries_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_morning_summaries
    ADD CONSTRAINT tenant_morning_summaries_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenant_onboarding_state tenant_onboarding_state_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_onboarding_state
    ADD CONSTRAINT tenant_onboarding_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenant_policies tenant_policies_set_by_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_policies
    ADD CONSTRAINT tenant_policies_set_by_action_id_fkey FOREIGN KEY (set_by_action_id) REFERENCES public.actions(id) ON DELETE SET NULL;


--
-- Name: tenant_policies tenant_policies_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_policies
    ADD CONSTRAINT tenant_policies_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tenant_polling_state tenant_polling_state_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_polling_state
    ADD CONSTRAINT tenant_polling_state_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: vendors vendors_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vendors
    ADD CONSTRAINT vendors_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: voice_calls voice_calls_conversation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_calls
    ADD CONSTRAINT voice_calls_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES public.conversations(id) ON DELETE CASCADE;


--
-- Name: voice_calls voice_calls_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_calls
    ADD CONSTRAINT voice_calls_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: voice_calls voice_calls_message_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_calls
    ADD CONSTRAINT voice_calls_message_id_fkey FOREIGN KEY (message_id) REFERENCES public.messages(id) ON DELETE SET NULL;


--
-- Name: voice_calls voice_calls_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.voice_calls
    ADD CONSTRAINT voice_calls_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: actions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.actions ENABLE ROW LEVEL SECURITY;

--
-- Name: bookings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.bookings ENABLE ROW LEVEL SECURITY;

--
-- Name: conversations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;

--
-- Name: customer_addresses; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.customer_addresses ENABLE ROW LEVEL SECURITY;

--
-- Name: customer_emails; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.customer_emails ENABLE ROW LEVEL SECURITY;

--
-- Name: customer_phones; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.customer_phones ENABLE ROW LEVEL SECURITY;

--
-- Name: customers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;

--
-- Name: events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;

--
-- Name: external_calendar_event_customers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_calendar_event_customers ENABLE ROW LEVEL SECURITY;

--
-- Name: external_calendar_events; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_calendar_events ENABLE ROW LEVEL SECURITY;

--
-- Name: external_invoice_header_versions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_invoice_header_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: external_invoice_lines; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_invoice_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: external_invoices; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_invoices ENABLE ROW LEVEL SECURITY;

--
-- Name: external_payments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.external_payments ENABLE ROW LEVEL SECURITY;

--
-- Name: imported_external_records; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.imported_external_records ENABLE ROW LEVEL SECURITY;

--
-- Name: inventory_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.inventory_items ENABLE ROW LEVEL SECURITY;

--
-- Name: invoice_lines; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.invoice_lines ENABLE ROW LEVEL SECURITY;

--
-- Name: invoices; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;

--
-- Name: messages; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

--
-- Name: oauth_pending_states; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.oauth_pending_states ENABLE ROW LEVEL SECURITY;

--
-- Name: operator_chat_turns; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_chat_turns ENABLE ROW LEVEL SECURITY;

--
-- Name: operator_sessions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: operators; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operators ENABLE ROW LEVEL SECURITY;

--
-- Name: payments; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;

--
-- Name: pricing_models; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.pricing_models ENABLE ROW LEVEL SECURITY;

--
-- Name: pricing_models pricing_models_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY pricing_models_tenant_isolation ON public.pricing_models USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: resources; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.resources ENABLE ROW LEVEL SECURITY;

--
-- Name: service_pricing_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.service_pricing_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: services; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.services ENABLE ROW LEVEL SECURITY;

--
-- Name: signet_vault_stub; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.signet_vault_stub ENABLE ROW LEVEL SECURITY;

--
-- Name: actions tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.actions USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: bookings tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.bookings USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: conversations tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.conversations USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: customer_addresses tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.customer_addresses USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: customer_emails tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.customer_emails USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: customer_phones tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.customer_phones USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: customers tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.customers USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: events tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.events USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_calendar_event_customers tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_calendar_event_customers USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_calendar_events tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_calendar_events USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_invoice_header_versions tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_invoice_header_versions USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_invoice_lines tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_invoice_lines USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_invoices tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_invoices USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: external_payments tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.external_payments USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: imported_external_records tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.imported_external_records USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: inventory_items tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.inventory_items USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: invoice_lines tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.invoice_lines USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: invoices tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.invoices USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: messages tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.messages USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: oauth_pending_states tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.oauth_pending_states USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operator_chat_turns tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_chat_turns USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operator_sessions tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_sessions USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operators tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operators USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: payments tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.payments USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: resources tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.resources USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: service_pricing_rules tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.service_pricing_rules USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: services tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.services USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: signet_vault_stub tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.signet_vault_stub USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenant_morning_summaries tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_morning_summaries USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenant_onboarding_state tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_onboarding_state USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenant_policies tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_policies USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenant_polling_state tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_polling_state USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenants tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenants USING ((id = public.app_current_tenant_id()));


--
-- Name: vendors tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.vendors USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: tenant_morning_summaries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_morning_summaries ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_onboarding_state; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_onboarding_state ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_policies; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_policies ENABLE ROW LEVEL SECURITY;

--
-- Name: tenant_polling_state; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_polling_state ENABLE ROW LEVEL SECURITY;

--
-- Name: tenants; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: vendors; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.vendors ENABLE ROW LEVEL SECURITY;

--
-- Name: voice_calls; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.voice_calls ENABLE ROW LEVEL SECURITY;

--
-- Name: voice_calls voice_calls_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY voice_calls_tenant_isolation ON public.voice_calls USING ((tenant_id = public.app_current_tenant_id()));


--
-- PostgreSQL database dump complete
--

\unrestrict dbmate


--
-- Dbmate schema migrations
--

INSERT INTO public.schema_migrations (version) VALUES
    ('20260427210000'),
    ('20260427210100'),
    ('20260427210200'),
    ('20260427210300'),
    ('20260427210400'),
    ('20260427210500'),
    ('20260427210600'),
    ('20260427210700'),
    ('20260427210800'),
    ('20260427210900'),
    ('20260427211000'),
    ('20260427211100'),
    ('20260427211200'),
    ('20260427211300'),
    ('20260427211400'),
    ('20260428020000'),
    ('20260428030000'),
    ('20260428040000'),
    ('20260428180523'),
    ('20260428184240'),
    ('20260428203534'),
    ('20260428211517'),
    ('20260428221919'),
    ('20260428225352'),
    ('20260428230920'),
    ('20260428234723'),
    ('20260429001114'),
    ('20260429005217'),
    ('20260429010356'),
    ('20260429015132'),
    ('20260429020252'),
    ('20260429023249'),
    ('20260429025928'),
    ('20260429050248'),
    ('20260429054959'),
    ('20260429143030'),
    ('20260430043023'),
    ('20260430062225'),
    ('20260430065057'),
    ('20260502215024');
