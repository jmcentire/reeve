# === Memory Email Sender (src_adapters_email_memory) v1 ===
#  Dependencies: ./interface
# In-memory email sender implementation for testing. Captures sent email messages in memory so test code can inspect and verify them. Provides convenience methods for finding messages by recipient.

# Module invariants:
#   - sent array is never null or undefined, always initialized as empty array
#   - sent array is readonly reference (cannot be reassigned), but contents are mutable
#   - Messages in sent array maintain insertion order (chronological)
#   - MemoryEmailSender implements the EmailSender interface

class MemoryEmailSender:
    """In-memory email sender that implements EmailSender interface and stores sent messages for test inspection"""
    sent: EmailMessage[]                     # required, Array of all email messages that have been sent

async def send(
    msg: EmailMessage,
) -> Promise<void>:
    """
    Sends an email message by appending it to the in-memory sent array. Does not actually transmit the email.

    Preconditions:
      - msg is a valid EmailMessage object

    Postconditions:
      - msg is appended to this.sent array
      - this.sent.length increases by 1

    Side effects: mutates_state
    Idempotent: no
    """
    ...

def reset() -> void:
    """
    Clears all sent messages from memory by setting the sent array length to 0

    Postconditions:
      - this.sent.length equals 0
      - All previously sent messages are removed

    Side effects: mutates_state
    Idempotent: yes
    """
    ...

def findLastTo(
    recipient: string,
) -> EmailMessage | undefined:
    """
    Finds the most recent email message sent to a particular recipient by searching the sent array in reverse chronological order

    Postconditions:
      - Returns the most recent EmailMessage where msg.to === recipient, or undefined if none found
      - Does not modify this.sent array

    Side effects: none
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['MemoryEmailSender', 'send', 'reset', 'findLastTo']
