\restrict dbmate

-- Dumped from database version 17.10 (Homebrew)
-- Dumped by pg_dump version 17.10 (Homebrew)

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
-- Name: events_allow_watermark_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.events_allow_watermark_update() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'UPDATE'
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.tenant_id IS NOT DISTINCT FROM OLD.tenant_id
       AND NEW.event_type IS NOT DISTINCT FROM OLD.event_type
       AND NEW.actor IS NOT DISTINCT FROM OLD.actor
       AND NEW.correlation_id IS NOT DISTINCT FROM OLD.correlation_id
       AND NEW.payload IS NOT DISTINCT FROM OLD.payload
       AND NEW.occurred_at IS NOT DISTINCT FROM OLD.occurred_at
       AND NEW.prev_hash IS NOT DISTINCT FROM OLD.prev_hash
       AND NEW.this_hash IS NOT DISTINCT FROM OLD.this_hash THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'events table is append-only; only shipment and attestation watermark updates are allowed'
        USING ERRCODE = 'P0001';
END;
$$;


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
    ship_lease_until timestamp with time zone,
    auto_shipped boolean DEFAULT false NOT NULL,
    CONSTRAINT actions_confidence_check CHECK (((confidence >= (0)::double precision) AND (confidence <= (1)::double precision))),
    CONSTRAINT actions_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'approved'::text, 'edited'::text, 'rejected'::text, 'shipped_auto'::text, 'failed'::text, 'unknown_outcome'::text]))),
    CONSTRAINT actions_review_class_check CHECK ((review_class = ANY (ARRAY['routine'::text, 'standard'::text, 'sensitive'::text, 'restricted'::text])))
);

ALTER TABLE ONLY public.actions FORCE ROW LEVEL SECURITY;


--
-- Name: alarm_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alarm_state (
    alarm_id text NOT NULL,
    fired_at timestamp with time zone DEFAULT now() NOT NULL,
    cleared_at timestamp with time zone,
    last_observed_value text,
    last_fired_by text,
    page_operation_id uuid,
    page_delivered_at timestamp with time zone
);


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
-- Name: baton_taint_drains; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baton_taint_drains (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_url text NOT NULL,
    reported_count integer NOT NULL,
    raw_response jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baton_taint_drains_reported_count_check CHECK ((reported_count >= 0))
);


--
-- Name: baton_taint_violations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.baton_taint_violations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    drain_id uuid NOT NULL,
    fingerprint text NOT NULL,
    category text NOT NULL,
    seed_node text NOT NULL,
    observed_node text NOT NULL,
    observed_in text NOT NULL,
    allowed_nodes text[] NOT NULL,
    baton_timestamp text,
    trace_id text,
    severity text NOT NULL,
    raw_payload jsonb NOT NULL,
    observed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT baton_taint_violations_observed_in_check CHECK ((observed_in = ANY (ARRAY['request'::text, 'response'::text])))
);


--
-- Name: beta_interest; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.beta_interest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    business_name text NOT NULL,
    vertical text,
    notes text,
    source text,
    ip_address text,
    user_agent text,
    disposition text DEFAULT 'pending'::text NOT NULL,
    ingested_message_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    contacted_at timestamp with time zone,
    CONSTRAINT beta_interest_business_name_check CHECK (((length(business_name) >= 1) AND (length(business_name) <= 200))),
    CONSTRAINT beta_interest_disposition_check CHECK ((disposition = ANY (ARRAY['pending'::text, 'contacted'::text, 'onboarded'::text, 'declined'::text]))),
    CONSTRAINT beta_interest_email_check CHECK (((length(email) <= 320) AND (email ~ '^.+@.+\..+$'::text))),
    CONSTRAINT beta_interest_notes_check CHECK (((notes IS NULL) OR (length(notes) <= 5000))),
    CONSTRAINT beta_interest_vertical_check CHECK (((vertical IS NULL) OR (length(vertical) <= 500)))
);


--
-- Name: TABLE beta_interest; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.beta_interest IS 'Lead capture from the marketing site. Pre-tenant; not RLS-scoped.';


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
-- Name: business_analyses; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.business_analyses (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    asked_by_operator_id uuid NOT NULL,
    question text NOT NULL,
    answer text NOT NULL,
    structured_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    tools_called text[] DEFAULT ARRAY[]::text[] NOT NULL,
    tokens_in integer,
    tokens_out integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.business_analyses FORCE ROW LEVEL SECURITY;


--
-- Name: component_health; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.component_health (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    instance_id text NOT NULL,
    component text NOT NULL,
    state text NOT NULL,
    detail text,
    observed_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: contract_violations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.contract_violations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    contract_id text NOT NULL,
    environment text NOT NULL,
    direction text NOT NULL,
    reason text NOT NULL,
    tenant_id uuid,
    correlation_id text,
    observed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT contract_violations_direction_check CHECK ((direction = ANY (ARRAY['in'::text, 'out'::text])))
);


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
    consent_state text DEFAULT 'unknown'::text NOT NULL,
    consent_recorded_at timestamp with time zone,
    consent_source text,
    CONSTRAINT customer_phones_consent_state_check CHECK ((consent_state = ANY (ARRAY['granted'::text, 'revoked'::text, 'unknown'::text]))),
    CONSTRAINT customer_phones_phone_e164_check CHECK ((phone_e164 ~ '^\+[1-9][0-9]{1,14}$'::text))
);

ALTER TABLE ONLY public.customer_phones FORCE ROW LEVEL SECURITY;


--
-- Name: COLUMN customer_phones.consent_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.customer_phones.consent_state IS 'TCPA consent state. granted/revoked/unknown. unknown = no record.';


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
-- Name: demo_chat_blacklist; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demo_chat_blacklist (
    ip_address text NOT NULL,
    reason text NOT NULL,
    blacklisted_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL
);


--
-- Name: demo_chat_cost_ledger; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demo_chat_cost_ledger (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid,
    call_kind text NOT NULL,
    cost_micro_usd integer NOT NULL,
    input_tokens integer,
    output_tokens integer,
    cached_tokens integer,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT demo_chat_cost_ledger_call_kind_check CHECK ((call_kind = ANY (ARRAY['supervisor_intent'::text, 'supervisor_quality'::text, 'receptionist'::text]))),
    CONSTRAINT demo_chat_cost_ledger_cost_micro_usd_check CHECK ((cost_micro_usd >= 0))
);


--
-- Name: demo_chat_message; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demo_chat_message (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id uuid NOT NULL,
    role text NOT NULL,
    body text NOT NULL,
    meta jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT demo_chat_message_body_check CHECK ((length(body) <= 8000)),
    CONSTRAINT demo_chat_message_role_check CHECK ((role = ANY (ARRAY['visitor'::text, 'agent'::text, 'supervisor'::text, 'system'::text])))
);


--
-- Name: demo_chat_session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.demo_chat_session (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ip_address text,
    user_agent text,
    state text DEFAULT 'pending'::text NOT NULL,
    message_count integer DEFAULT 0 NOT NULL,
    message_budget integer DEFAULT 3 NOT NULL,
    locked_at timestamp with time zone,
    locked_reason text,
    registered_beta_interest_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT demo_chat_session_message_budget_check CHECK ((message_budget = ANY (ARRAY[3, 7]))),
    CONSTRAINT demo_chat_session_message_count_check CHECK ((message_count >= 0)),
    CONSTRAINT demo_chat_session_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'soft_rejected'::text, 'approved'::text, 'locked'::text])))
);


--
-- Name: TABLE demo_chat_session; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.demo_chat_session IS 'Marketing-site demo-chat session. Pre-tenant; not RLS-scoped.';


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
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    prev_hash text,
    this_hash text DEFAULT ''::text NOT NULL,
    chain_seq bigint NOT NULL,
    chronicler_shipped_at timestamp with time zone,
    tessera_attested_at timestamp with time zone,
    tessera_batch_id uuid
);

ALTER TABLE ONLY public.events FORCE ROW LEVEL SECURITY;


--
-- Name: events_chain_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.events_chain_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: events_chain_seq_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.events_chain_seq_seq OWNED BY public.events.chain_seq;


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
-- Name: factory_info_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factory_info_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    submission_id uuid NOT NULL,
    round integer NOT NULL,
    questions jsonb DEFAULT '[]'::jsonb NOT NULL,
    answered_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT factory_info_requests_round_check CHECK ((round >= 1))
);

ALTER TABLE ONLY public.factory_info_requests FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE factory_info_requests; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.factory_info_requests IS 'Structured information requests the codified gate emits after the autonomous round cap with unresolved gaps. answered_at nullable = still outstanding.';


--
-- Name: factory_reviews; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factory_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    submission_id uuid NOT NULL,
    round integer NOT NULL,
    verdict text NOT NULL,
    gaps jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT factory_reviews_round_check CHECK ((round >= 1)),
    CONSTRAINT factory_reviews_verdict_check CHECK ((verdict = ANY (ARRAY['comprehensive'::text, 'needs_info'::text, 'feedback'::text])))
);

ALTER TABLE ONLY public.factory_reviews FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE factory_reviews; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.factory_reviews IS 'One row per comprehensiveness review round for a submission. Records the codified gate verdict and the structured gaps it found.';


--
-- Name: factory_submissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.factory_submissions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    kind text NOT NULL,
    title text,
    status text DEFAULT 'intake'::text NOT NULL,
    submitted_by text,
    problem_statement text,
    acceptance_criteria text,
    affected_surface text,
    concrete_example text,
    additive_scope text,
    tech_spec text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT factory_submissions_kind_check CHECK ((kind = ANY (ARRAY['spec'::text, 'feature_request'::text, 'bug'::text]))),
    CONSTRAINT factory_submissions_status_check CHECK ((status = ANY (ARRAY['intake'::text, 'needs_info'::text, 'comprehensive'::text, 'generating'::text, 'in_demo'::text, 'approved'::text, 'merged'::text, 'rejected'::text]))),
    CONSTRAINT factory_submissions_title_check CHECK (((title IS NULL) OR ((length(title) >= 1) AND (length(title) <= 200))))
);

ALTER TABLE ONLY public.factory_submissions FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE factory_submissions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.factory_submissions IS 'Software-factory Phase 1 intake. One row per SPEC / FEATURE_REQUEST / BUG submission, with the STRUCTURED fields the codified comprehensiveness gate reads. tech_spec is optional, never required.';


--
-- Name: fsm_connections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fsm_connections (
    tenant_id uuid NOT NULL,
    fsm_provider text NOT NULL,
    auth_mode text NOT NULL,
    webhook_secret_hint text,
    connected_by uuid,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    disconnected_at timestamp with time zone,
    active boolean DEFAULT true NOT NULL,
    CONSTRAINT fsm_connections_auth_mode_check CHECK ((auth_mode = ANY (ARRAY['api_key'::text, 'oauth_bearer'::text]))),
    CONSTRAINT fsm_connections_fsm_provider_check CHECK ((fsm_provider = ANY (ARRAY['housecallpro'::text, 'jobber'::text])))
);

ALTER TABLE ONLY public.fsm_connections FORCE ROW LEVEL SECURITY;


--
-- Name: fsm_customers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fsm_customers (
    reeve_customer_id uuid NOT NULL,
    tenant_id uuid NOT NULL,
    fsm_provider text NOT NULL,
    fsm_customer_id text NOT NULL,
    last_synced_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fsm_customers_fsm_provider_check CHECK ((fsm_provider = ANY (ARRAY['housecallpro'::text, 'jobber'::text])))
);

ALTER TABLE ONLY public.fsm_customers FORCE ROW LEVEL SECURITY;


--
-- Name: fsm_jobs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fsm_jobs (
    reeve_booking_id uuid,
    tenant_id uuid NOT NULL,
    fsm_provider text NOT NULL,
    fsm_job_id text NOT NULL,
    last_synced_at timestamp with time zone,
    sync_status text DEFAULT 'pending'::text NOT NULL,
    last_status text,
    last_sync_error text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT fsm_jobs_fsm_provider_check CHECK ((fsm_provider = ANY (ARRAY['housecallpro'::text, 'jobber'::text]))),
    CONSTRAINT fsm_jobs_sync_status_check CHECK ((sync_status = ANY (ARRAY['pending'::text, 'synced'::text, 'failed'::text, 'reconciled'::text])))
);

ALTER TABLE ONLY public.fsm_jobs FORCE ROW LEVEL SECURITY;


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
-- Name: operation_manifest; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operation_manifest (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    instance_id text NOT NULL,
    op_id text NOT NULL,
    op_kind text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text NOT NULL,
    current_owner text,
    tenant_id uuid,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_error text,
    dispatch_attempted_at timestamp with time zone,
    CONSTRAINT operation_manifest_status_check CHECK ((status = ANY (ARRAY['intent'::text, 'in_flight'::text, 'done'::text, 'failed'::text, 'quarantined'::text])))
);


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
-- Name: operator_context_capsules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_context_capsules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    owner_operator_id uuid NOT NULL,
    data_scope text NOT NULL,
    origin_hat text NOT NULL,
    allowed_recipient_hats text[] DEFAULT '{}'::text[] NOT NULL,
    redaction_policy text NOT NULL,
    content jsonb DEFAULT '{}'::jsonb NOT NULL,
    source_refs jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_by_action_id uuid,
    expires_at timestamp with time zone NOT NULL,
    reauth_after timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT operator_context_capsules_data_scope_check CHECK ((data_scope = ANY (ARRAY['public_business_profile'::text, 'customer_profile'::text, 'customer_messages'::text, 'team_operations'::text, 'financial_summary'::text, 'financial_records'::text, 'policy_state'::text, 'admin_controls'::text]))),
    CONSTRAINT operator_context_capsules_expiry_check CHECK ((expires_at > created_at)),
    CONSTRAINT operator_context_capsules_origin_hat_check CHECK ((origin_hat = ANY (ARRAY['operations'::text, 'finance'::text, 'admin'::text]))),
    CONSTRAINT operator_context_capsules_reauth_check CHECK ((reauth_after <= expires_at)),
    CONSTRAINT operator_context_capsules_redaction_policy_check CHECK ((redaction_policy = ANY (ARRAY['none'::text, 'summary'::text, 'status_only'::text, 'counts_only'::text])))
);

ALTER TABLE ONLY public.operator_context_capsules FORCE ROW LEVEL SECURITY;


--
-- Name: operator_invites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    email public.citext NOT NULL,
    role text NOT NULL,
    display_name text,
    invited_by uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '7 days'::interval) NOT NULL,
    accepted_at timestamp with time zone,
    accepted_operator_id uuid,
    revoked_at timestamp with time zone,
    revoked_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT operator_invites_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'journeyman'::text, 'apprentice'::text, 'bookkeeper'::text, 'read_only'::text])))
);

ALTER TABLE ONLY public.operator_invites FORCE ROW LEVEL SECURITY;


--
-- Name: operator_notification_prefs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_notification_prefs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    operator_id uuid NOT NULL,
    notification_type text NOT NULL,
    channel text NOT NULL,
    enabled boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT operator_notification_prefs_channel_check CHECK ((channel = ANY (ARRAY['email'::text, 'in_app'::text, 'sms'::text, 'push'::text])))
);

ALTER TABLE ONLY public.operator_notification_prefs FORCE ROW LEVEL SECURITY;


--
-- Name: operator_notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.operator_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    operator_id uuid NOT NULL,
    notification_type text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    link_url text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    delivered_channels text[] DEFAULT ARRAY[]::text[] NOT NULL,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.operator_notifications FORCE ROW LEVEL SECURITY;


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
-- Name: platform_admins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.platform_admins (
    operator_id uuid NOT NULL,
    granted_at timestamp with time zone DEFAULT now() NOT NULL,
    granted_by text,
    note text
);


--
-- Name: TABLE platform_admins; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.platform_admins IS 'Operators with platform super-admin authority. Provisioned out-of-band (ops/scripts/grant-platform-admin.ts), never from a request or a self-asserted email. The /admin gate checks membership here. No tenant_id: platform-level, outside the per-tenant RLS regime.';


--
-- Name: platform_billing_subscriptions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.platform_billing_subscriptions (
    tenant_id uuid NOT NULL,
    stripe_customer_id text NOT NULL,
    stripe_subscription_id text,
    stripe_price_id text,
    last_stripe_status text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.platform_billing_subscriptions FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE platform_billing_subscriptions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.platform_billing_subscriptions IS 'PLATFORM subscription billing: tenant <-> Stripe customer/subscription mapping (one platform Stripe account, NOT Connect). The Herald webhook drain resolves tenant_id from a Stripe id here.';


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
-- Name: stripe_webhook_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.stripe_webhook_events (
    stripe_event_id text NOT NULL,
    event_type text NOT NULL,
    herald_message_id text,
    stripe_object_id text,
    processed_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE stripe_webhook_events; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.stripe_webhook_events IS 'Platform-wide dedup ledger for processed Stripe billing webhook events, keyed on the Stripe event id (evt_*). No tenant_id RLS: billing events arrive without tenant context and the dedup key is platform-wide; accessed only via the privileged path.';


--
-- Name: system_mode; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_mode (
    id text DEFAULT 'current'::text NOT NULL,
    mode text NOT NULL,
    stack_state jsonb DEFAULT '{}'::jsonb NOT NULL,
    derived_at timestamp with time zone DEFAULT now() NOT NULL,
    derived_by text NOT NULL,
    CONSTRAINT system_mode_id_check CHECK ((id = 'current'::text))
);


--
-- Name: tenant_compliance_components; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_compliance_components (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    component_id text NOT NULL,
    state text DEFAULT 'inactive'::text NOT NULL,
    operator_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    activated_at timestamp with time zone,
    suspended_at timestamp with time zone,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tenant_compliance_components_state_check CHECK ((state = ANY (ARRAY['inactive'::text, 'pending_operator_action'::text, 'active'::text, 'suspended'::text, 'deprecated'::text])))
);

ALTER TABLE ONLY public.tenant_compliance_components FORCE ROW LEVEL SECURITY;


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
-- Name: tenant_public_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tenant_public_profiles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    slug text NOT NULL,
    tagline text DEFAULT ''::text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    services jsonb DEFAULT '[]'::jsonb NOT NULL,
    faqs jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_published boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    onboarding_banner_dismissed boolean DEFAULT false NOT NULL,
    CONSTRAINT tenant_public_profiles_faqs_check CHECK ((jsonb_typeof(faqs) = 'array'::text)),
    CONSTRAINT tenant_public_profiles_services_check CHECK ((jsonb_typeof(services) = 'array'::text))
);

ALTER TABLE ONLY public.tenant_public_profiles FORCE ROW LEVEL SECURITY;


--
-- Name: COLUMN tenant_public_profiles.onboarding_banner_dismissed; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tenant_public_profiles.onboarding_banner_dismissed IS 'TRUE once the "drafted from your vertical" banner has been dismissed
     (close button or first save).';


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
    receptionist_voice_profile text DEFAULT 'warm_professional'::text NOT NULL,
    hours_text text DEFAULT ''::text NOT NULL,
    contact_email text,
    contact_phone text,
    vertical_id text,
    provisioning_state text DEFAULT 'ready'::text NOT NULL,
    billing_state text DEFAULT 'active'::text NOT NULL,
    security_state text DEFAULT 'healthy'::text NOT NULL,
    CONSTRAINT tenants_billing_state_check CHECK ((billing_state = ANY (ARRAY['none'::text, 'trialing'::text, 'active'::text, 'past_due'::text, 'canceled'::text]))),
    CONSTRAINT tenants_provisioning_state_check CHECK ((provisioning_state = ANY (ARRAY['unprovisioned'::text, 'provisioning'::text, 'ready'::text, 'failed'::text]))),
    CONSTRAINT tenants_receptionist_voice_profile_check CHECK ((receptionist_voice_profile = ANY (ARRAY['warm_professional'::text, 'direct_transactional'::text, 'boutique_personal'::text, 'formal_dispatch'::text]))),
    CONSTRAINT tenants_security_state_check CHECK ((security_state = ANY (ARRAY['healthy'::text, 'keys_missing'::text, 'suspended'::text]))),
    CONSTRAINT tenants_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'suspended'::text, 'archived'::text]))),
    CONSTRAINT tenants_voice_mode_check CHECK ((voice_mode = ANY (ARRAY['voicemail'::text, 'live'::text])))
);

ALTER TABLE ONLY public.tenants FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE tenants; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tenants IS 'One row per tenant business. Tenants table itself is RLS-protected by id rather than tenant_id.';


--
-- Name: COLUMN tenants.vertical_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tenants.vertical_id IS 'Snake_case vertical archetype id from src/domain/vertical-catalog.ts.
     NULL until the operator picks one (typically during onboarding step 2).';


--
-- Name: COLUMN tenants.provisioning_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tenants.provisioning_state IS 'SaaS provisioning core: is the tenant machinery wired? unprovisioned|provisioning|ready|failed. Transition graph + authority in src/domain/tenant-lifecycle.ts.';


--
-- Name: COLUMN tenants.billing_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tenants.billing_state IS 'SaaS provisioning core (STUB): financial standing. none|trialing|active|past_due|canceled. Set by the real Stripe/Herald slice; mirrors Stripe subscription statuses.';


--
-- Name: COLUMN tenants.security_state; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tenants.security_state IS 'SaaS provisioning core: credential health. healthy|keys_missing|suspended.';


--
-- Name: tessera_receipts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tessera_receipts (
    batch_id uuid NOT NULL,
    tenant_id uuid,
    first_event_id uuid NOT NULL,
    last_event_id uuid NOT NULL,
    root_hash text NOT NULL,
    prev_root_hash text,
    signer_key_id text NOT NULL,
    signature_b64 text NOT NULL,
    signed_at timestamp with time zone NOT NULL,
    r2_key text,
    r2_uploaded_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: tickets; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tickets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid NOT NULL,
    customer_id uuid,
    action_id uuid,
    parent_ticket_id uuid,
    title text NOT NULL,
    description text,
    status text DEFAULT 'open'::text NOT NULL,
    priority text DEFAULT 'medium'::text NOT NULL,
    due_date date,
    owner_id uuid,
    created_by_operator_id uuid,
    proposed_by_action_id uuid,
    completed_at timestamp with time zone,
    cancelled_at timestamp with time zone,
    cancellation_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT tickets_priority_check CHECK ((priority = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'urgent'::text]))),
    CONSTRAINT tickets_status_check CHECK ((status = ANY (ARRAY['open'::text, 'in_progress'::text, 'done'::text, 'cancelled'::text]))),
    CONSTRAINT tickets_title_check CHECK (((length(title) >= 1) AND (length(title) <= 200)))
);

ALTER TABLE ONLY public.tickets FORCE ROW LEVEL SECURITY;


--
-- Name: TABLE tickets; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tickets IS 'Operator-managed work items that are not actions. v0.6+. Companion to the review queue: actions are drafts to ship, tickets are follow-ups to remember.';


--
-- Name: trace_samples; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trace_samples (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id uuid,
    op text NOT NULL,
    correlation_id text,
    outcome text NOT NULL,
    elapsed_ms integer NOT NULL,
    entries jsonb DEFAULT '[]'::jsonb NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone DEFAULT now() NOT NULL
);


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
-- Name: witness_decisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.witness_decisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    input jsonb NOT NULL,
    response_shape jsonb NOT NULL,
    authorized_roles text[] NOT NULL,
    surfaces text[] NOT NULL,
    context_hash text,
    requires_two_person boolean DEFAULT false NOT NULL,
    timeout_at timestamp with time zone NOT NULL,
    ack_at timestamp with time zone,
    ack_surface text,
    ack_operator text,
    fallback_fired_at timestamp with time zone,
    first_operator text,
    first_at timestamp with time zone,
    first_rationale text,
    first_answer jsonb,
    second_operator text,
    second_at timestamp with time zone,
    second_rationale text,
    second_answer jsonb,
    status text DEFAULT 'open'::text NOT NULL,
    closed_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    CONSTRAINT witness_decisions_status_check CHECK ((status = ANY (ARRAY['open'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text, 'timeout'::text, 'context_changed'::text])))
);


--
-- Name: events chain_seq; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.events ALTER COLUMN chain_seq SET DEFAULT nextval('public.events_chain_seq_seq'::regclass);


--
-- Name: actions actions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actions
    ADD CONSTRAINT actions_pkey PRIMARY KEY (id);


--
-- Name: alarm_state alarm_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alarm_state
    ADD CONSTRAINT alarm_state_pkey PRIMARY KEY (alarm_id);


--
-- Name: auth_events auth_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_events
    ADD CONSTRAINT auth_events_pkey PRIMARY KEY (id);


--
-- Name: baton_taint_drains baton_taint_drains_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baton_taint_drains
    ADD CONSTRAINT baton_taint_drains_pkey PRIMARY KEY (id);


--
-- Name: baton_taint_violations baton_taint_violations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baton_taint_violations
    ADD CONSTRAINT baton_taint_violations_pkey PRIMARY KEY (id);


--
-- Name: beta_interest beta_interest_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.beta_interest
    ADD CONSTRAINT beta_interest_pkey PRIMARY KEY (id);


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
-- Name: business_analyses business_analyses_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.business_analyses
    ADD CONSTRAINT business_analyses_pkey PRIMARY KEY (id);


--
-- Name: component_health component_health_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.component_health
    ADD CONSTRAINT component_health_pkey PRIMARY KEY (id);


--
-- Name: contract_violations contract_violations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contract_violations
    ADD CONSTRAINT contract_violations_pkey PRIMARY KEY (id);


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
-- Name: demo_chat_blacklist demo_chat_blacklist_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_blacklist
    ADD CONSTRAINT demo_chat_blacklist_pkey PRIMARY KEY (ip_address);


--
-- Name: demo_chat_cost_ledger demo_chat_cost_ledger_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_cost_ledger
    ADD CONSTRAINT demo_chat_cost_ledger_pkey PRIMARY KEY (id);


--
-- Name: demo_chat_message demo_chat_message_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_message
    ADD CONSTRAINT demo_chat_message_pkey PRIMARY KEY (id);


--
-- Name: demo_chat_session demo_chat_session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_session
    ADD CONSTRAINT demo_chat_session_pkey PRIMARY KEY (id);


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
-- Name: factory_info_requests factory_info_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_info_requests
    ADD CONSTRAINT factory_info_requests_pkey PRIMARY KEY (id);


--
-- Name: factory_reviews factory_reviews_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_reviews
    ADD CONSTRAINT factory_reviews_pkey PRIMARY KEY (id);


--
-- Name: factory_submissions factory_submissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_submissions
    ADD CONSTRAINT factory_submissions_pkey PRIMARY KEY (id);


--
-- Name: fsm_connections fsm_connections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fsm_connections
    ADD CONSTRAINT fsm_connections_pkey PRIMARY KEY (tenant_id);


--
-- Name: fsm_customers fsm_customers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fsm_customers
    ADD CONSTRAINT fsm_customers_pkey PRIMARY KEY (tenant_id, fsm_provider, fsm_customer_id);


--
-- Name: fsm_jobs fsm_jobs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fsm_jobs
    ADD CONSTRAINT fsm_jobs_pkey PRIMARY KEY (tenant_id, fsm_provider, fsm_job_id);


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
-- Name: operation_manifest operation_manifest_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operation_manifest
    ADD CONSTRAINT operation_manifest_pkey PRIMARY KEY (id);


--
-- Name: operator_chat_turns operator_chat_turns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_chat_turns
    ADD CONSTRAINT operator_chat_turns_pkey PRIMARY KEY (id);


--
-- Name: operator_context_capsules operator_context_capsules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_context_capsules
    ADD CONSTRAINT operator_context_capsules_pkey PRIMARY KEY (id);


--
-- Name: operator_invites operator_invites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_invites
    ADD CONSTRAINT operator_invites_pkey PRIMARY KEY (id);


--
-- Name: operator_notification_prefs operator_notification_prefs_operator_id_notification_type_c_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notification_prefs
    ADD CONSTRAINT operator_notification_prefs_operator_id_notification_type_c_key UNIQUE (operator_id, notification_type, channel);


--
-- Name: operator_notification_prefs operator_notification_prefs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notification_prefs
    ADD CONSTRAINT operator_notification_prefs_pkey PRIMARY KEY (id);


--
-- Name: operator_notifications operator_notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notifications
    ADD CONSTRAINT operator_notifications_pkey PRIMARY KEY (id);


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
-- Name: platform_admins platform_admins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_admins
    ADD CONSTRAINT platform_admins_pkey PRIMARY KEY (operator_id);


--
-- Name: platform_billing_subscriptions platform_billing_subscriptions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_billing_subscriptions
    ADD CONSTRAINT platform_billing_subscriptions_pkey PRIMARY KEY (tenant_id);


--
-- Name: platform_billing_subscriptions platform_billing_subscriptions_stripe_customer_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_billing_subscriptions
    ADD CONSTRAINT platform_billing_subscriptions_stripe_customer_id_key UNIQUE (stripe_customer_id);


--
-- Name: platform_billing_subscriptions platform_billing_subscriptions_stripe_subscription_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_billing_subscriptions
    ADD CONSTRAINT platform_billing_subscriptions_stripe_subscription_id_key UNIQUE (stripe_subscription_id);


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
-- Name: stripe_webhook_events stripe_webhook_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.stripe_webhook_events
    ADD CONSTRAINT stripe_webhook_events_pkey PRIMARY KEY (stripe_event_id);


--
-- Name: system_mode system_mode_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_mode
    ADD CONSTRAINT system_mode_pkey PRIMARY KEY (id);


--
-- Name: tenant_compliance_components tenant_compliance_components_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_compliance_components
    ADD CONSTRAINT tenant_compliance_components_pkey PRIMARY KEY (id);


--
-- Name: tenant_compliance_components tenant_compliance_components_tenant_id_component_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_compliance_components
    ADD CONSTRAINT tenant_compliance_components_tenant_id_component_id_key UNIQUE (tenant_id, component_id);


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
-- Name: tenant_public_profiles tenant_public_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_public_profiles
    ADD CONSTRAINT tenant_public_profiles_pkey PRIMARY KEY (id);


--
-- Name: tenant_public_profiles tenant_public_profiles_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_public_profiles
    ADD CONSTRAINT tenant_public_profiles_slug_key UNIQUE (slug);


--
-- Name: tenant_public_profiles tenant_public_profiles_tenant_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_public_profiles
    ADD CONSTRAINT tenant_public_profiles_tenant_id_key UNIQUE (tenant_id);


--
-- Name: tenants tenants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenants
    ADD CONSTRAINT tenants_pkey PRIMARY KEY (id);


--
-- Name: tessera_receipts tessera_receipts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tessera_receipts
    ADD CONSTRAINT tessera_receipts_pkey PRIMARY KEY (batch_id);


--
-- Name: tickets tickets_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_pkey PRIMARY KEY (id);


--
-- Name: trace_samples trace_samples_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trace_samples
    ADD CONSTRAINT trace_samples_pkey PRIMARY KEY (id);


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
-- Name: witness_decisions witness_decisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.witness_decisions
    ADD CONSTRAINT witness_decisions_pkey PRIMARY KEY (id);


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
-- Name: actions_sync_booking_to_fsm_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX actions_sync_booking_to_fsm_unique ON public.actions USING btree (tenant_id, action_type, ((payload ->> 'bookingId'::text))) WHERE ((action_type = 'sync_booking_to_fsm'::text) AND (payload ? 'bookingId'::text));


--
-- Name: actions_tenant_disposition_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_tenant_disposition_idx ON public.actions USING btree (tenant_id, disposition, created_at DESC);


--
-- Name: actions_tenant_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX actions_tenant_pending_idx ON public.actions USING btree (tenant_id, created_at DESC) WHERE (disposition = 'pending'::text);


--
-- Name: alarm_state_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX alarm_state_active_idx ON public.alarm_state USING btree (alarm_id) WHERE (cleared_at IS NULL);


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
-- Name: baton_taint_violations_observed_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX baton_taint_violations_observed_at_idx ON public.baton_taint_violations USING btree (observed_at DESC);


--
-- Name: beta_interest_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX beta_interest_created_idx ON public.beta_interest USING btree (created_at DESC);


--
-- Name: beta_interest_disposition_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX beta_interest_disposition_idx ON public.beta_interest USING btree (disposition, created_at DESC);


--
-- Name: beta_interest_email_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX beta_interest_email_idx ON public.beta_interest USING btree (email);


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
-- Name: business_analyses_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX business_analyses_operator_idx ON public.business_analyses USING btree (asked_by_operator_id, created_at DESC);


--
-- Name: business_analyses_tenant_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX business_analyses_tenant_created_idx ON public.business_analyses USING btree (tenant_id, created_at DESC);


--
-- Name: component_health_component_time_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX component_health_component_time_idx ON public.component_health USING btree (component, observed_at DESC);


--
-- Name: component_health_recent_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX component_health_recent_idx ON public.component_health USING btree (component, instance_id, observed_at DESC);


--
-- Name: contract_violations_window_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX contract_violations_window_idx ON public.contract_violations USING btree (contract_id, environment, observed_at DESC);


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
-- Name: demo_chat_blacklist_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_chat_blacklist_expiry_idx ON public.demo_chat_blacklist USING btree (expires_at);


--
-- Name: demo_chat_cost_ledger_day_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_chat_cost_ledger_day_idx ON public.demo_chat_cost_ledger USING btree (occurred_at);


--
-- Name: demo_chat_message_session_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_chat_message_session_idx ON public.demo_chat_message USING btree (session_id, created_at);


--
-- Name: demo_chat_session_ip_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_chat_session_ip_idx ON public.demo_chat_session USING btree (ip_address, created_at DESC);


--
-- Name: demo_chat_session_state_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX demo_chat_session_state_idx ON public.demo_chat_session USING btree (state, created_at DESC);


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
-- Name: events_tenant_chain_head_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_tenant_chain_head_idx ON public.events USING btree (tenant_id, chain_seq DESC) WHERE (this_hash <> ''::text);


--
-- Name: events_tenant_chain_seq_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX events_tenant_chain_seq_idx ON public.events USING btree (tenant_id, chain_seq);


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
-- Name: factory_info_requests_submission_round_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX factory_info_requests_submission_round_idx ON public.factory_info_requests USING btree (tenant_id, submission_id, round);


--
-- Name: factory_reviews_submission_round_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX factory_reviews_submission_round_idx ON public.factory_reviews USING btree (tenant_id, submission_id, round);


--
-- Name: factory_submissions_tenant_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX factory_submissions_tenant_status_idx ON public.factory_submissions USING btree (tenant_id, status, created_at DESC);


--
-- Name: idx_events_chronicler_unshipped; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_events_chronicler_unshipped ON public.events USING btree (occurred_at) WHERE (chronicler_shipped_at IS NULL);


--
-- Name: idx_events_tessera_unattested; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_events_tessera_unattested ON public.events USING btree (occurred_at) WHERE (tessera_attested_at IS NULL);


--
-- Name: idx_fsm_customers_reeve; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fsm_customers_reeve ON public.fsm_customers USING btree (tenant_id, reeve_customer_id);


--
-- Name: idx_fsm_jobs_pending_sync; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fsm_jobs_pending_sync ON public.fsm_jobs USING btree (tenant_id, created_at) WHERE (sync_status = ANY (ARRAY['pending'::text, 'failed'::text]));


--
-- Name: idx_fsm_jobs_reeve_booking; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fsm_jobs_reeve_booking ON public.fsm_jobs USING btree (tenant_id, reeve_booking_id) WHERE (reeve_booking_id IS NOT NULL);


--
-- Name: idx_tessera_receipts_signed_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tessera_receipts_signed_at ON public.tessera_receipts USING btree (signed_at DESC);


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
-- Name: operation_manifest_active_op_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX operation_manifest_active_op_idx ON public.operation_manifest USING btree (op_id) WHERE (status = ANY (ARRAY['intent'::text, 'in_flight'::text, 'quarantined'::text]));


--
-- Name: operation_manifest_instance_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operation_manifest_instance_idx ON public.operation_manifest USING btree (instance_id, status) WHERE (status = ANY (ARRAY['intent'::text, 'in_flight'::text]));


--
-- Name: operation_manifest_reconcile_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operation_manifest_reconcile_idx ON public.operation_manifest USING btree (status, updated_at) WHERE (status = ANY (ARRAY['intent'::text, 'in_flight'::text]));


--
-- Name: operator_chat_turns_tenant_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_chat_turns_tenant_operator_idx ON public.operator_chat_turns USING btree (tenant_id, operator_id, created_at DESC);


--
-- Name: operator_context_capsules_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_context_capsules_active_idx ON public.operator_context_capsules USING btree (tenant_id, owner_operator_id, expires_at DESC);


--
-- Name: operator_context_capsules_scope_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_context_capsules_scope_idx ON public.operator_context_capsules USING btree (tenant_id, data_scope, expires_at DESC);


--
-- Name: operator_invites_pending_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX operator_invites_pending_unique ON public.operator_invites USING btree (tenant_id, email) WHERE ((accepted_at IS NULL) AND (revoked_at IS NULL));


--
-- Name: operator_invites_tenant_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_invites_tenant_created_idx ON public.operator_invites USING btree (tenant_id, created_at DESC);


--
-- Name: operator_invites_token_hash_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX operator_invites_token_hash_unique ON public.operator_invites USING btree (token_hash);


--
-- Name: operator_notification_prefs_operator_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_notification_prefs_operator_idx ON public.operator_notification_prefs USING btree (operator_id);


--
-- Name: operator_notifications_operator_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_notifications_operator_created_idx ON public.operator_notifications USING btree (operator_id, created_at DESC);


--
-- Name: operator_notifications_unread_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX operator_notifications_unread_idx ON public.operator_notifications USING btree (operator_id, created_at DESC) WHERE (read_at IS NULL);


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
-- Name: tenant_compliance_components_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_compliance_components_active_idx ON public.tenant_compliance_components USING btree (tenant_id) WHERE (state = 'active'::text);


--
-- Name: tenant_compliance_components_tenant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_compliance_components_tenant_idx ON public.tenant_compliance_components USING btree (tenant_id);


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
-- Name: tenant_public_profiles_published_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tenant_public_profiles_published_idx ON public.tenant_public_profiles USING btree (is_published) WHERE (is_published = true);


--
-- Name: tickets_customer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tickets_customer_idx ON public.tickets USING btree (tenant_id, customer_id, created_at DESC) WHERE (customer_id IS NOT NULL);


--
-- Name: tickets_tenant_owner_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tickets_tenant_owner_open_idx ON public.tickets USING btree (tenant_id, owner_id, due_date) WHERE (status = ANY (ARRAY['open'::text, 'in_progress'::text]));


--
-- Name: tickets_tenant_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tickets_tenant_status_idx ON public.tickets USING btree (tenant_id, status, due_date, created_at DESC);


--
-- Name: trace_samples_op_outcome_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX trace_samples_op_outcome_idx ON public.trace_samples USING btree (op, outcome, ended_at DESC);


--
-- Name: trace_samples_tenant_time_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX trace_samples_tenant_time_idx ON public.trace_samples USING btree (tenant_id, ended_at DESC);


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
-- Name: witness_decisions_awaiting_second_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX witness_decisions_awaiting_second_idx ON public.witness_decisions USING btree (kind, first_at DESC) WHERE ((status = 'open'::text) AND (first_operator IS NOT NULL));


--
-- Name: witness_decisions_kind_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX witness_decisions_kind_idx ON public.witness_decisions USING btree (kind, created_at DESC);


--
-- Name: witness_decisions_open_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX witness_decisions_open_idx ON public.witness_decisions USING btree (status, timeout_at) WHERE (status = 'open'::text);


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
-- Name: demo_chat_session demo_chat_session_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER demo_chat_session_set_updated_at BEFORE UPDATE ON public.demo_chat_session FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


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

CREATE TRIGGER events_no_update BEFORE UPDATE ON public.events FOR EACH ROW EXECUTE FUNCTION public.events_allow_watermark_update();


--
-- Name: external_calendar_events external_calendar_events_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER external_calendar_events_set_updated_at BEFORE UPDATE ON public.external_calendar_events FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: external_invoices external_invoices_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER external_invoices_set_updated_at BEFORE UPDATE ON public.external_invoices FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


--
-- Name: factory_submissions factory_submissions_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER factory_submissions_set_updated_at BEFORE UPDATE ON public.factory_submissions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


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
-- Name: tenant_compliance_components tenant_compliance_components_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tenant_compliance_components_set_updated_at BEFORE UPDATE ON public.tenant_compliance_components FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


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
-- Name: tickets tickets_set_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tickets_set_updated_at BEFORE UPDATE ON public.tickets FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();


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
-- Name: baton_taint_violations baton_taint_violations_drain_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.baton_taint_violations
    ADD CONSTRAINT baton_taint_violations_drain_id_fkey FOREIGN KEY (drain_id) REFERENCES public.baton_taint_drains(id) ON DELETE CASCADE;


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
-- Name: business_analyses business_analyses_asked_by_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.business_analyses
    ADD CONSTRAINT business_analyses_asked_by_operator_id_fkey FOREIGN KEY (asked_by_operator_id) REFERENCES public.operators(id) ON DELETE RESTRICT;


--
-- Name: business_analyses business_analyses_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.business_analyses
    ADD CONSTRAINT business_analyses_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: contract_violations contract_violations_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contract_violations
    ADD CONSTRAINT contract_violations_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE SET NULL;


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
-- Name: demo_chat_cost_ledger demo_chat_cost_ledger_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_cost_ledger
    ADD CONSTRAINT demo_chat_cost_ledger_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.demo_chat_session(id) ON DELETE SET NULL;


--
-- Name: demo_chat_message demo_chat_message_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_message
    ADD CONSTRAINT demo_chat_message_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.demo_chat_session(id) ON DELETE CASCADE;


--
-- Name: demo_chat_session demo_chat_session_registered_beta_interest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.demo_chat_session
    ADD CONSTRAINT demo_chat_session_registered_beta_interest_id_fkey FOREIGN KEY (registered_beta_interest_id) REFERENCES public.beta_interest(id) ON DELETE SET NULL;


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
-- Name: factory_info_requests factory_info_requests_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_info_requests
    ADD CONSTRAINT factory_info_requests_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES public.factory_submissions(id) ON DELETE CASCADE;


--
-- Name: factory_info_requests factory_info_requests_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_info_requests
    ADD CONSTRAINT factory_info_requests_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: factory_reviews factory_reviews_submission_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_reviews
    ADD CONSTRAINT factory_reviews_submission_id_fkey FOREIGN KEY (submission_id) REFERENCES public.factory_submissions(id) ON DELETE CASCADE;


--
-- Name: factory_reviews factory_reviews_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_reviews
    ADD CONSTRAINT factory_reviews_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: factory_submissions factory_submissions_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.factory_submissions
    ADD CONSTRAINT factory_submissions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: fsm_customers fsm_customers_reeve_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fsm_customers
    ADD CONSTRAINT fsm_customers_reeve_customer_id_fkey FOREIGN KEY (reeve_customer_id) REFERENCES public.customers(id) ON DELETE CASCADE;


--
-- Name: fsm_jobs fsm_jobs_reeve_booking_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fsm_jobs
    ADD CONSTRAINT fsm_jobs_reeve_booking_id_fkey FOREIGN KEY (reeve_booking_id) REFERENCES public.bookings(id) ON DELETE SET NULL;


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
-- Name: operation_manifest operation_manifest_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operation_manifest
    ADD CONSTRAINT operation_manifest_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE RESTRICT;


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
-- Name: operator_context_capsules operator_context_capsules_created_by_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_context_capsules
    ADD CONSTRAINT operator_context_capsules_created_by_action_id_fkey FOREIGN KEY (created_by_action_id) REFERENCES public.actions(id) ON DELETE SET NULL;


--
-- Name: operator_context_capsules operator_context_capsules_owner_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_context_capsules
    ADD CONSTRAINT operator_context_capsules_owner_operator_id_fkey FOREIGN KEY (owner_operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: operator_context_capsules operator_context_capsules_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_context_capsules
    ADD CONSTRAINT operator_context_capsules_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operator_invites operator_invites_accepted_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_invites
    ADD CONSTRAINT operator_invites_accepted_operator_id_fkey FOREIGN KEY (accepted_operator_id) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: operator_invites operator_invites_invited_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_invites
    ADD CONSTRAINT operator_invites_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.operators(id) ON DELETE RESTRICT;


--
-- Name: operator_invites operator_invites_revoked_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_invites
    ADD CONSTRAINT operator_invites_revoked_by_fkey FOREIGN KEY (revoked_by) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: operator_invites operator_invites_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_invites
    ADD CONSTRAINT operator_invites_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operator_notification_prefs operator_notification_prefs_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notification_prefs
    ADD CONSTRAINT operator_notification_prefs_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: operator_notification_prefs operator_notification_prefs_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notification_prefs
    ADD CONSTRAINT operator_notification_prefs_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: operator_notifications operator_notifications_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notifications
    ADD CONSTRAINT operator_notifications_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: operator_notifications operator_notifications_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.operator_notifications
    ADD CONSTRAINT operator_notifications_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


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
-- Name: platform_admins platform_admins_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_admins
    ADD CONSTRAINT platform_admins_operator_id_fkey FOREIGN KEY (operator_id) REFERENCES public.operators(id) ON DELETE CASCADE;


--
-- Name: platform_billing_subscriptions platform_billing_subscriptions_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.platform_billing_subscriptions
    ADD CONSTRAINT platform_billing_subscriptions_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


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
-- Name: tenant_compliance_components tenant_compliance_components_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_compliance_components
    ADD CONSTRAINT tenant_compliance_components_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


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
-- Name: tenant_public_profiles tenant_public_profiles_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tenant_public_profiles
    ADD CONSTRAINT tenant_public_profiles_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: tickets tickets_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_action_id_fkey FOREIGN KEY (action_id) REFERENCES public.actions(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_created_by_operator_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_created_by_operator_id_fkey FOREIGN KEY (created_by_operator_id) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_customer_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_customer_id_fkey FOREIGN KEY (customer_id) REFERENCES public.customers(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.operators(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_parent_ticket_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_parent_ticket_id_fkey FOREIGN KEY (parent_ticket_id) REFERENCES public.tickets(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_proposed_by_action_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_proposed_by_action_id_fkey FOREIGN KEY (proposed_by_action_id) REFERENCES public.actions(id) ON DELETE SET NULL;


--
-- Name: tickets tickets_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tickets
    ADD CONSTRAINT tickets_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE CASCADE;


--
-- Name: trace_samples trace_samples_tenant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trace_samples
    ADD CONSTRAINT trace_samples_tenant_id_fkey FOREIGN KEY (tenant_id) REFERENCES public.tenants(id) ON DELETE SET NULL;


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
-- Name: business_analyses; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.business_analyses ENABLE ROW LEVEL SECURITY;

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
-- Name: factory_info_requests; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.factory_info_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: factory_info_requests factory_info_requests_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY factory_info_requests_tenant_isolation ON public.factory_info_requests USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


--
-- Name: factory_reviews; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.factory_reviews ENABLE ROW LEVEL SECURITY;

--
-- Name: factory_reviews factory_reviews_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY factory_reviews_tenant_isolation ON public.factory_reviews USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


--
-- Name: factory_submissions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.factory_submissions ENABLE ROW LEVEL SECURITY;

--
-- Name: factory_submissions factory_submissions_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY factory_submissions_tenant_isolation ON public.factory_submissions USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


--
-- Name: fsm_connections; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fsm_connections ENABLE ROW LEVEL SECURITY;

--
-- Name: fsm_connections fsm_connections_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fsm_connections_tenant_isolation ON public.fsm_connections USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


--
-- Name: fsm_customers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fsm_customers ENABLE ROW LEVEL SECURITY;

--
-- Name: fsm_customers fsm_customers_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fsm_customers_tenant_isolation ON public.fsm_customers USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


--
-- Name: fsm_jobs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fsm_jobs ENABLE ROW LEVEL SECURITY;

--
-- Name: fsm_jobs fsm_jobs_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fsm_jobs_tenant_isolation ON public.fsm_jobs USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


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
-- Name: operator_context_capsules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_context_capsules ENABLE ROW LEVEL SECURITY;

--
-- Name: operator_invites; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_invites ENABLE ROW LEVEL SECURITY;

--
-- Name: operator_notification_prefs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_notification_prefs ENABLE ROW LEVEL SECURITY;

--
-- Name: operator_notifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.operator_notifications ENABLE ROW LEVEL SECURITY;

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
-- Name: platform_billing_subscriptions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.platform_billing_subscriptions ENABLE ROW LEVEL SECURITY;

--
-- Name: platform_billing_subscriptions platform_billing_subscriptions_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY platform_billing_subscriptions_tenant_isolation ON public.platform_billing_subscriptions USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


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
-- Name: tenant_compliance_components; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_compliance_components ENABLE ROW LEVEL SECURITY;

--
-- Name: actions tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.actions USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: bookings tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.bookings USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: business_analyses tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.business_analyses USING ((tenant_id = public.app_current_tenant_id()));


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
-- Name: operator_context_capsules tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_context_capsules USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operator_invites tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_invites USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operator_notification_prefs tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_notification_prefs USING ((tenant_id = public.app_current_tenant_id()));


--
-- Name: operator_notifications tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.operator_notifications USING ((tenant_id = public.app_current_tenant_id()));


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
-- Name: tenant_compliance_components tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_compliance_components USING ((tenant_id = public.app_current_tenant_id()));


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
-- Name: tenant_public_profiles tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tenant_isolation ON public.tenant_public_profiles USING ((tenant_id = public.app_current_tenant_id()));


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
-- Name: tenant_public_profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenant_public_profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: tenants; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

--
-- Name: tickets; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;

--
-- Name: tickets tickets_tenant_isolation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY tickets_tenant_isolation ON public.tickets USING ((tenant_id = public.app_current_tenant_id())) WITH CHECK ((tenant_id = public.app_current_tenant_id()));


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
    ('20260502215024'),
    ('20260502230304'),
    ('20260503020953'),
    ('20260503023251'),
    ('20260504000000'),
    ('20260504010000'),
    ('20260504020000'),
    ('20260504030000'),
    ('20260505000000'),
    ('20260505010000'),
    ('20260505020000'),
    ('20260505030000'),
    ('20260505040000'),
    ('20260505050000'),
    ('20260506035800'),
    ('20260506050051'),
    ('20260506051358'),
    ('20260506053531'),
    ('20260506053857'),
    ('20260506133113'),
    ('20260506140000'),
    ('20260506172348'),
    ('20260506172910'),
    ('20260507010000'),
    ('20260527010000'),
    ('20260613075422'),
    ('20260613075500'),
    ('20260613081446'),
    ('20260613083707'),
    ('20260613102802'),
    ('20260613104031'),
    ('20260613121248'),
    ('20260613150000'),
    ('20260614040000'),
    ('20260616230000'),
    ('20260616231000'),
    ('20260701000000'),
    ('20260701010000');
