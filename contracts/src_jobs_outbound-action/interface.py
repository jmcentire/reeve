# === Outbound Action Shipper (src_jobs_outbound-action) v1 ===
#  Dependencies: ../adapters/email/tenant-sender-interface.js, ../adapters/telephony/interface.js, ../compliance/hipaa.js, ../compliance/tcpa.js, ../domain/types.js, ../hypervisor/policies.js, ../observability/logger.js, ../persistence/actions.js, ../persistence/bookings.js, ../persistence/conversations.js, ../persistence/customer-phones.js, ../persistence/tenant-compliance.js, ../persistence/tenant-policies.js
# Bridge between operator decisions (review queue approvals) and external vendor mutations (email sends, SMS, booking changes). Retrieves approved actions from the database, routes them to vendor adapters by action_type via a pluggable handler registry, enforces ship-time policies (TCPA, HIPAA, tenant-specific rules), and records success/failure state. Implements per-action backoff to avoid retry storms when database writes fail.

# Module invariants:
#   - RETRY_BACKOFF_MS = 60000 (one minute backoff window)
#   - Default action batch limit = 200
#   - retryAfter Map is in-memory only; cleared on process restart
#   - actionHandlers Map is populated at module load time by registerActionHandler calls
#   - Effective payload = action.payloadFinal ?? action.payload (operator edits win over original)
#   - Policy checks run at ship time (not just approve time) to enforce rules added between approve and ship
#   - TCPA gate active only if isComponentActive(tenantId, TCPA_COMPONENT_ID) returns true
#   - HIPAA gate active only if isComponentActive(tenantId, HIPAA_COMPONENT_ID) returns true
#   - Unsupported action types (no handler registered) stay 'approved' and surface every cycle until handler registered or operator rejects
#   - Email action types with same payload shape (send_email_reply, send_appointment_confirmation, send_faq_reply, send_quote, send_payment_reminder) all route to shipEmailReply
#   - Booking actions (book/reschedule/cancel) rely on database exclusion constraint for overlapping-booking safety
#   - Supply pickup runs are advisory-only in v0.5; no external vendor called, external_send_id = action.id

class ShipOutboundArgs:
    """Arguments for shipOutboundActions: vendor adapters and batch limit"""
    emailSender: TenantEmailSender           # required, Required email adapter for sending tenant emails
    telephony: Telephony = None              # optional, Optional telephony adapter; send_sms_reply actions marked unsupported if absent
    limit: number = 200                      # optional, Soft cap on actions per cycle; defaults to 200

class ShipOutboundResult:
    """Result counters and error details from a shipOutboundActions cycle"""
    considered: number                       # required, Total actions retrieved from listShippableActions
    shipped: number                          # required, Actions successfully dispatched and marked shipped
    failed: number                           # required, Actions that threw errors during shipping
    skippedUnsupported: number               # required, Actions with no registered handler or missing telephony adapter
    errors: ReadonlyArray<{actionId: ActionId; error: string}> # required, Detailed error list for failed actions

class ShipOneOutcome:
    """Result discriminator for single action shipping attempt"""
    kind: string                             # required, custom(kind === 'shipped' || kind === 'unsupported'), Either 'shipped' (success) or 'unsupported' (no handler or missing adapter)

class ShipOneDeps:
    """Vendor adapter dependencies passed to action handlers"""
    emailSender: TenantEmailSender           # required
    telephony: Telephony = None              # optional

ActionHandler = primitive  # Function signature for pluggable action handlers: (action, deps) => Promise<ShipOneOutcome>

class PolicyViolationError:
    """Error subclass for ship-time policy violations; logged at info level as expected behavior"""
    name: string                             # required
    message: string                          # required, Formatted as 'policy denied at ship time — <reason>'

class TcpaConsentError:
    """Error subclass for TCPA compliance gate violations (revoked or absent SMS consent)"""
    name: string                             # required
    message: string                          # required, Formatted as 'tcpa: <reason>'

class HipaaPhiError:
    """Error subclass for HIPAA PHI-keyword violations in outbound messages"""
    name: string                             # required
    message: string                          # required, Formatted as 'hipaa: <reason>' with matched keyword list

async def shipOutboundActions(
    args: ShipOutboundArgs,
) -> Promise<ShipOutboundResult>:
    """
    Main entry point: fetches approved actions, ships each via registered handlers with backoff retry logic, and returns aggregated results. Runs once per scheduler tick.

    Preconditions:
      - args.emailSender is a valid TenantEmailSender instance
      - args.limit >= 1 if provided, else defaults to 200

    Postconditions:
      - Returns result.considered === number of actions retrieved from listShippableActions
      - result.shipped + result.failed + result.skippedUnsupported <= result.considered (backoff-skipped actions excluded from all counters)
      - Actions in backoff window (retryAfter map) are skipped without incrementing any result counter except internal skippedBackoff log
      - Successful actions are marked shipped in database via markActionShipped
      - Failed actions are marked failed in database via markActionFailed (unless markActionFailed itself throws, triggering backoff)
      - retryAfter map updated with Date.now() + 60000 for actions where markActionFailed threw

    Errors:
      - DatabaseReadFailure (Error): listShippableActions throws
          propagates: true
      - ShipOneFailure (Error): shipOne throws (policy violation, vendor error, validation error)
          caught: true
          increments_failed_counter: true
          logged: true
      - MarkActionFailedFailure (Error): markActionFailed throws (DB write failure)
          caught: true
          triggers_backoff: true
          logged_at_error_level: true

    Side effects: Reads: listShippableActions database query, Writes: markActionShipped, markActionFailed database mutations, Mutates global retryAfter Map (in-memory backoff state), Vendor API calls via shipOne handlers (email sends, SMS, booking mutations), Logs via logger.info/warn/error
    Idempotent: no
    """
    ...

def registerActionHandler(
    actionType: string,
    handler: ActionHandler,
) -> void:
    """
    Registers a handler function for a given action_type in the global actionHandlers map. Called at module load time for first-party handlers; future plugin SDK will expose this for third-party handlers.

    Preconditions:
      - actionType is non-empty string
      - handler is a valid async function

    Postconditions:
      - actionHandlers.has(actionType) === true
      - actionHandlers.get(actionType) === handler

    Side effects: Mutates global actionHandlers Map
    Idempotent: no
    """
    ...

def __test_clearActionHandlers() -> void:
    """
    Test utility that clears the actionHandlers registry. Never called in production; exported for tests that need isolated registry state.

    Postconditions:
      - actionHandlers.size === 0

    Side effects: Clears global actionHandlers Map
    Idempotent: no
    """
    ...

def hasActionHandler(
    actionType: string,
) -> boolean:
    """
    Returns whether a handler is registered for the given actionType. Used by role-catalog parity tests to verify every role-declared action has an outbound handler.

    Postconditions:
      - Returns true iff actionHandlers.has(actionType)
      - No side effects on registry state

    Side effects: none
    Idempotent: no
    """
    ...

async def enforceShipTimePolicies(
    action: Action,
) -> Promise<void>:
    """
    Re-checks tenant policies at ship time using the effective payload (payloadFinal ?? payload). Throws PolicyViolationError if any violations found; prevents bypassing policies added after approval.

    Preconditions:
      - action.tenantId is valid TenantId
      - action.actionType is non-empty string
      - action.payload is object

    Postconditions:
      - If no violations: returns without error
      - If violations: throws PolicyViolationError with concatenated violation reasons

    Errors:
      - PolicyViolationError (PolicyViolationError): checkPolicies returns non-empty violations array
          message_format: policy denied at ship time — <policyKey>: <reason>; ...
      - CheckPoliciesFailure (Error): checkPolicies throws (database error, malformed policy)
          propagates: true

    Side effects: Reads tenant policies via checkPolicies
    Idempotent: no
    """
    ...

async def shipOne(
    action: Action,
    deps: ShipOneDeps,
) -> Promise<ShipOneOutcome>:
    """
    Ships a single action by enforcing policies then dispatching to the registered handler. Returns ShipOneOutcome discriminator. Logs warning if no handler registered.

    Preconditions:
      - action is valid Action object
      - deps.emailSender is valid TenantEmailSender

    Postconditions:
      - If handler registered and succeeds: returns {kind: 'shipped'}
      - If no handler registered: logs warning and returns {kind: 'unsupported'}
      - If handler throws: propagates exception

    Errors:
      - PolicyViolationError (PolicyViolationError): enforceShipTimePolicies throws PolicyViolationError
          propagates: true
      - HandlerError (Error): Registered handler throws (validation, vendor error, TCPA/HIPAA gate)
          propagates: true

    Side effects: Calls enforceShipTimePolicies (reads policies), Calls registered handler (may send email, SMS, write DB), Logs warning if no handler found
    Idempotent: no
    """
    ...

async def shipSmsReply(
    action: Action,
    telephony: Telephony,
) -> Promise<void>:
    """
    Ships send_sms_reply action: validates payload, enforces TCPA consent gates (when active), enforces HIPAA PHI-keyword gates (when active), sends SMS via telephony adapter, marks action shipped.

    Preconditions:
      - action.payload or action.payloadFinal contains 'to' (non-empty string)
      - action.payload or action.payloadFinal contains 'body' (non-empty string)
      - telephony is valid Telephony instance

    Postconditions:
      - If TCPA active and recipient revoked consent: throws TcpaConsentError
      - If TCPA active and messageClass=marketing and consent not granted: throws TcpaConsentError
      - If HIPAA active and body contains PHI keywords: throws HipaaPhiError
      - If all gates pass: telephony.sendSms called and action marked shipped with result.externalId

    Errors:
      - MissingRequiredFields (Error): payload missing 'to' or 'body'
          message_format: send_sms_reply payload missing required fields (to, body) for action <actionId>
      - TcpaConsentError (TcpaConsentError): TCPA active and (consent revoked OR marketing message without granted consent)
          message_prefix: tcpa: 
      - HipaaPhiError (HipaaPhiError): HIPAA active and body contains PHI keywords
          message_prefix: hipaa: 
          includes_matched_terms: true
      - TelephonyError (Error): telephony.sendSms throws (vendor API error)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws (database error)
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Reads TCPA component active state via isComponentActive, Reads phone consent via getPhoneConsent (if TCPA active), Reads HIPAA component active state via isComponentActive, Detects PHI keywords via detectPhiKeywords (if HIPAA active), Sends SMS via telephony.sendSms, Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

async def shipTenantPolicy(
    action: Action,
) -> Promise<void>:
    """
    Ships set_tenant_policy action: validates payload (key, value), applies policy via applyTenantPolicy, marks action shipped with action.id as external_send_id (no external vendor).

    Preconditions:
      - action.payload or action.payloadFinal contains 'key' (non-empty string)
      - action.payload or action.payloadFinal contains 'value' (object)

    Postconditions:
      - Policy applied via applyTenantPolicy with setByActionId = action.id
      - Action marked shipped with external_send_id = action.id

    Errors:
      - MissingKey (Error): payload.key missing or non-string
          message_format: set_tenant_policy missing key for action <actionId>
      - MissingValue (Error): payload.value missing or non-object
          message_format: set_tenant_policy missing value for action <actionId>
      - ApplyPolicyError (Error): applyTenantPolicy throws (database error, constraint violation)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Writes policy via applyTenantPolicy, Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

async def shipEmailReply(
    action: Action,
    sender: TenantEmailSender,
) -> Promise<void>:
    """
    Ships send_email_reply action: validates payload (to, subject, body), enforces HIPAA PHI gates (when active) on subject and body, retrieves conversation thread for reply-in-thread, sends email via emailSender, marks action shipped.

    Preconditions:
      - action.payload or action.payloadFinal contains 'to', 'subject', 'body' (all non-empty strings)
      - sender is valid TenantEmailSender instance

    Postconditions:
      - If HIPAA active and subject or body contains PHI keywords: throws HipaaPhiError
      - If action has conversationId with matching vendor thread: email sent with externalThreadId for reply-in-thread
      - Email sent via sender.send and action marked shipped with result.externalId

    Errors:
      - MissingRequiredFields (Error): payload missing 'to', 'subject', or 'body'
          message_format: send_email_reply payload missing required fields (to, subject, body) for action <actionId>
      - HipaaPhiError (HipaaPhiError): HIPAA active and subject or body contains PHI keywords
          message_prefix: hipaa: 
          includes_matched_terms: true
      - EmailSenderError (Error): sender.send throws (vendor API error)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Reads HIPAA component active state via isComponentActive, Detects PHI keywords in subject and body via detectPhiKeywords (if HIPAA active), Reads conversation thread via getConversationById (if action.conversationId present), Sends email via sender.send, Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

def readString(
    value: unknown,
) -> string | null:
    """
    Helper that validates value is non-empty string; returns the string or null. Used for payload field validation.

    Postconditions:
      - Returns value if typeof value === 'string' && value.length > 0
      - Returns null otherwise

    Side effects: none
    Idempotent: no
    """
    ...

async def shipBookAppointment(
    action: Action,
) -> Promise<void>:
    """
    Ships book_appointment action: validates payload (customerId, resourceId, startsAt, endsAt, optional supplies/notes), validates time ordering, creates booking via createBooking, marks action shipped with booking.id.

    Preconditions:
      - action.payload or action.payloadFinal contains customerId, resourceId, startsAt, endsAt (all non-empty strings)
      - startsAt and endsAt are valid ISO8601 date strings
      - endsAt > startsAt

    Postconditions:
      - Booking created in database via createBooking
      - Action marked shipped with booking.id as external_send_id

    Errors:
      - MissingRequiredFields (Error): payload missing customerId, resourceId, startsAt, or endsAt
          message_format: book_appointment payload missing required fields (customerId, resourceId, startsAt, endsAt) for action <actionId>
      - InvalidTimeOrdering (Error): endsAt <= startsAt
          message_format: book_appointment endsAt must be after startsAt for action <actionId>
      - CreateBookingError (Error): createBooking throws (database constraint violation, missing customer/resource)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Writes booking via createBooking (database insert; may fail on exclusion constraint if overlapping), Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

async def shipRescheduleAppointment(
    action: Action,
) -> Promise<void>:
    """
    Ships reschedule_appointment action: validates payload (bookingId, newStartsAt, newEndsAt, optional reason), validates time ordering, reschedules booking via rescheduleBooking, marks action shipped with booking.id.

    Preconditions:
      - action.payload or action.payloadFinal contains bookingId, newStartsAt, newEndsAt (all non-empty strings)
      - newStartsAt and newEndsAt are valid ISO8601 date strings
      - newEndsAt > newStartsAt

    Postconditions:
      - Booking rescheduled via rescheduleBooking
      - Action marked shipped with booking.id as external_send_id

    Errors:
      - MissingRequiredFields (Error): payload missing bookingId, newStartsAt, or newEndsAt
          message_format: reschedule_appointment payload missing required fields for action <actionId>
      - InvalidTimeOrdering (Error): newEndsAt <= newStartsAt
          message_format: reschedule_appointment newEndsAt must be after newStartsAt for action <actionId>
      - RescheduleBookingError (Error): rescheduleBooking throws (booking not found, constraint violation)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Writes booking via rescheduleBooking (database update; may fail on exclusion constraint or missing booking), Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

async def shipCancelAppointment(
    action: Action,
) -> Promise<void>:
    """
    Ships cancel_appointment action: validates payload (bookingId, reason), cancels booking via cancelBooking, marks action shipped with booking.id.

    Preconditions:
      - action.payload or action.payloadFinal contains bookingId and reason (both non-empty strings)

    Postconditions:
      - Booking canceled via cancelBooking
      - Action marked shipped with booking.id as external_send_id

    Errors:
      - MissingRequiredFields (Error): payload missing bookingId or reason
          message_format: cancel_appointment payload missing required fields (bookingId, reason) for action <actionId>
      - CancelBookingError (Error): cancelBooking throws (booking not found)
          propagates: true
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Writes booking via cancelBooking (database update; may fail on missing booking), Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

async def shipSupplyPickupRun(
    action: Action,
) -> Promise<void>:
    """
    Ships propose_supply_pickup_run action: validates payload (pickupStartsAt, pickupEndsAt, supplier, items), validates time ordering, marks action shipped with action.id (no external vendor in v0.5; advisory only).

    Preconditions:
      - action.payload or action.payloadFinal contains pickupStartsAt, pickupEndsAt, supplier (all non-empty strings)
      - action.payload or action.payloadFinal contains items (non-empty array of strings)
      - pickupStartsAt and pickupEndsAt are valid ISO8601 date strings
      - pickupEndsAt > pickupStartsAt

    Postconditions:
      - Action marked shipped with action.id as external_send_id (no external vendor)

    Errors:
      - MissingRequiredFields (Error): payload missing pickupStartsAt, pickupEndsAt, supplier, or items
          message_format: propose_supply_pickup_run payload missing required fields for action <actionId>
      - InvalidTimeOrdering (Error): pickupEndsAt <= pickupStartsAt
          message_format: propose_supply_pickup_run pickupEndsAt must be after pickupStartsAt for action <actionId>
      - MarkShippedError (Error): markActionShipped throws
          propagates: true

    Side effects: Reads effective payload from action.payloadFinal ?? action.payload, Writes action shipped state via markActionShipped
    Idempotent: no
    """
    ...

def readDate(
    value: unknown,
) -> Date | null:
    """
    Helper that parses ISO8601 date string into Date object; returns null if value is not a valid date string.

    Postconditions:
      - Returns Date object if value is string and parses to valid Date
      - Returns null if value is not string or parses to Invalid Date

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ShipOutboundArgs', 'ShipOutboundResult', 'ShipOneOutcome', 'ShipOneDeps', 'PolicyViolationError', 'TcpaConsentError', 'HipaaPhiError', 'shipOutboundActions', 'Error', 'registerActionHandler', '__test_clearActionHandlers', 'hasActionHandler', 'enforceShipTimePolicies', 'shipOne', 'shipSmsReply', 'shipTenantPolicy', 'shipEmailReply', 'readString', 'shipBookAppointment', 'shipRescheduleAppointment', 'shipCancelAppointment', 'shipSupplyPickupRun', 'readDate']
