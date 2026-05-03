# === SMS Keywords Compliance (src_compliance_sms-keywords) v1 ===
# Generic SMS opt-out/opt-in keyword detection for inbound messages. Recognizes CTIA-compliant STOP keywords (stop, stopall, end, cancel, unsubscribe, quit) and START keywords (start, unstop, yes) by normalizing input (trim + lowercase) and exact-matching against canonical sets. Conservative design: only exact matches trigger; longer messages containing keywords are ignored to prevent false positives.

# Module invariants:
#   - STOP_KEYWORDS is a readonly set containing exactly: stop, stopall, end, cancel, unsubscribe, quit
#   - START_KEYWORDS is a readonly set containing exactly: start, unstop, yes
#   - Keyword matching is case-insensitive and whitespace-trimming but exact-match only (no partial matches)
#   - Functions are pure: same input always produces same output with no side effects

SmsMessageClass = 'transactional' | 'marketing'

def isStopKeyword(
    body: string,
) -> boolean:
    """
    Detects if an SMS message body is an opt-out keyword per CTIA Common Short Code Handbook. Normalizes input (trim whitespace, lowercase) and matches against canonical STOP keywords: stop, stopall, end, cancel, unsubscribe, quit. Conservative: only exact matches trigger; partial matches in longer messages do not.

    Postconditions:
      - Returns true if and only if body.trim().toLowerCase() exactly matches one of: stop, stopall, end, cancel, unsubscribe, quit
      - Returns false for any partial match or longer message containing a stop keyword

    Side effects: none
    Idempotent: yes
    """
    ...

def isStartKeyword(
    body: string,
) -> boolean:
    """
    Detects if an SMS message body is an opt-in keyword. Normalizes input (trim whitespace, lowercase) and matches against canonical START keywords: start, unstop, yes. Conservative: only exact matches trigger.

    Postconditions:
      - Returns true if and only if body.trim().toLowerCase() exactly matches one of: start, unstop, yes
      - Returns false for any partial match or longer message containing a start keyword

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['SmsMessageClass', 'isStopKeyword', 'isStartKeyword']
