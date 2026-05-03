# === Operator Chat Persistence (src_persistence_operator-chat) v1 ===
#  Dependencies: ../domain/types, ./actions, ./tenant-context
# Append-only persistence for operator chat turns (role, content, payload, optional action_id). Tenant-scoped via RLS. Each chat thread is per (tenant, operator) partition. Supports appending new turns and listing historical turns with configurable ordering.

# Module invariants:
#   - Chat turns are append-only; no updates or deletes exposed
#   - Each chat thread is partitioned by (tenant_id, operator_id)
#   - Row-level security (RLS) enforces tenant isolation
#   - created_at is server-generated and immutable
#   - payload defaults to empty object if not provided
#   - actionId defaults to null if not provided
#   - Default list limit is 50 turns
#   - Default list direction is 'asc' (oldest-first within recent window)

ChatTurnId = primitive  # Branded string type for chat turn identifiers. Nominal typing via unique symbol brand.

class ChatRole(Enum):
    """The role of a chat turn participant"""
    operator = "operator"
    agent = "agent"
    system = "system"

class ChatTurn:
    """A single chat turn in the operator conversation log"""
    id: ChatTurnId                           # required, Unique identifier for this turn
    tenantId: TenantId                       # required, Tenant that owns this chat thread
    operatorId: OperatorId                   # required, Operator participating in this thread
    role: ChatRole                           # required, Role of the message sender
    content: string                          # required, The message content
    payload: Record<string, unknown>         # required, Arbitrary structured metadata for this turn
    actionId: ActionId | null                # required, Optional reference to an action that triggered or resulted from this turn
    createdAt: Date                          # required, Timestamp when the turn was created

class Row:
    """Database row shape for operator_chat_turns table"""
    id: string                               # required
    tenant_id: string                        # required
    operator_id: string                      # required
    role: ChatRole                           # required
    content: string                          # required
    payload: Record<string, unknown>         # required
    action_id: string | null                 # required
    created_at: Date                         # required

class AppendTurnArgs:
    """Arguments for appending a new chat turn"""
    operatorId: OperatorId                   # required, The operator for this chat thread
    role: ChatRole                           # required, The role of the message sender
    content: string                          # required, The message content
    payload: Record<string, unknown> = {}    # optional, Optional structured metadata
    actionId: ActionId | null = null         # optional, Optional action reference

class ListChatTurnsOptions:
    """Options for listing chat turns"""
    limit: number = 50                       # optional, Maximum number of turns to return
    direction: 'asc' | 'desc' = 'asc'        # optional, Sort order: 'asc' = oldest first (chat-natural), 'desc' = newest first

def chatTurnId(
    s: string,
) -> ChatTurnId:
    """
    Brands a plain string as a ChatTurnId. Type-safe constructor for nominal ChatTurnId type.

    Postconditions:
      - Returns input string cast to ChatTurnId branded type

    Side effects: none
    Idempotent: yes
    """
    ...

def rowToTurn(
    row: Row,
) -> ChatTurn:
    """
    Maps a database Row to a ChatTurn domain object. Converts snake_case DB fields to camelCase, applies type branding, and handles nullable action_id.

    Postconditions:
      - Returns ChatTurn with all fields mapped from row
      - actionId is null if row.action_id is null or falsy, otherwise branded as ActionId

    Side effects: none
    Idempotent: yes
    """
    ...

async def appendChatTurn(
    tenantId: TenantId,
    args: AppendTurnArgs,
) -> Promise<ChatTurn>:
    """
    Appends a new chat turn to the operator_chat_turns table. Inserts a row with tenant_id, operator_id, role, content, payload, and optional action_id. Returns the created ChatTurn with generated id and created_at.

    Postconditions:
      - A new row is inserted into operator_chat_turns
      - Returns ChatTurn with server-generated id and created_at
      - payload defaults to {} if not provided
      - actionId defaults to null if not provided

    Errors:
      - NoRowReturned (Error): Database INSERT does not return a row
          message: appendChatTurn returned no row
      - DatabaseError (Error): Database query fails (connection, constraint violation, etc.)

    Side effects: Inserts row into operator_chat_turns table
    Idempotent: no
    """
    ...

async def listChatTurns(
    tenantId: TenantId,
    operatorId: OperatorId,
    options: ListChatTurnsOptions = {},
) -> Promise<readonly ChatTurn[]>:
    """
    Lists chat turns for a given tenant and operator. Supports configurable limit (default 50) and direction (default 'asc'). 'asc' returns oldest-first within the most recent N turns via subquery; 'desc' returns newest-first directly.

    Postconditions:
      - Returns array of ChatTurn objects ordered by created_at
      - If direction='asc': oldest-first within the most recent limit turns
      - If direction='desc': newest-first, up to limit turns
      - Empty array if no turns exist for the operator

    Errors:
      - DatabaseError (Error): Database query fails (connection, RLS violation, etc.)

    Side effects: Reads from operator_chat_turns table
    Idempotent: yes
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['ChatRole', 'ChatTurn', 'Row', 'AppendTurnArgs', 'ListChatTurnsOptions', 'chatTurnId', 'rowToTurn', 'appendChatTurn', 'Error', 'listChatTurns']
