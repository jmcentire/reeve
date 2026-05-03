# === Job-Operator Routing Kernel (src_domain_job-routing) v1 ===
#  Dependencies: ./geo.js, ./types.js
# Pure skill-job routing kernel that matches operators to jobs based on certifications, categories, geographic proximity, time windows, and capacity. Returns eligibility, 0..1 fit scores, and human-readable reasons for each operator. NULL skill_profile semantics: operators with no profile accept any job (v0 single-operator default).

# Module invariants:
#   - NULL skill profile operators always receive eligible=true, score=0.5
#   - All scores are in range [0, 1]
#   - Ineligible operators always have score=0
#   - Soft score components are averaged when multiple are present
#   - Missing soft signals do not penalize score (default to 0.5 when no components)
#   - Hard filters (certifications, categories, distance) are evaluated before soft scoring
#   - Distance calculation uses haversineMiles from geo module
#   - Time window overlap uses UTC hours and minutes only (daily recurring comparison)
#   - Proximity scoring: 0 miles → 1.0, at service radius → 0.0
#   - Capacity fit scoring: job fits in daily capacity → 1.0, exceeds capacity → 0.0

class JobMatchInput:
    """Job requirements for matching. Empty/undefined fields mean no constraints in that dimension."""
    requiredCertifications: list<string> = None # optional, Skills the job demands. Empty/undefined means no skill constraints.
    requiredCategories: list<string> = None  # optional, Job categories required. Empty/undefined means no category constraints.
    locationLat: number = None               # optional, Job site latitude. When omitted, distance scoring is skipped.
    locationLng: number = None               # optional, Job site longitude. When omitted, distance scoring is skipped.
    timeWindowStart: Date = None             # optional, Job window start time. When omitted, time-window scoring is skipped.
    timeWindowEnd: Date = None               # optional, Job window end time. When omitted, time-window scoring is skipped.
    durationHours: number = None             # optional, Expected job duration in hours for capacity fit scoring.

class OperatorMatchInput:
    """Operator profile for matching against jobs."""
    operatorId: OperatorId                   # required, Unique operator identifier
    homeLat: number = None                   # optional, Operator home base latitude for distance-from-site. Tenant address or operator-specific home.
    homeLng: number = None                   # optional, Operator home base longitude for distance-from-site.
    skillProfile: OperatorSkillProfile | null # required, Operator skill profile. NULL means operator accepts any job, any time, any place (v0 default).

class MatchResult:
    """Result of matching one operator to a job."""
    operatorId: OperatorId                   # required, Operator being evaluated
    eligible: boolean                        # required, Whether operator passes all hard filters
    score: number                            # required, Fit score 0..1 based on soft factors (proximity, time overlap, capacity)
    reasons: list<string>                    # required, Human-readable explanations for eligibility and score components

def rankCandidates(
    job: JobMatchInput,
    operators: list<OperatorMatchInput>,
) -> list<MatchResult>:
    """
    Ranks a set of operators against a job. Eligible candidates come first, sorted by descending score. Ineligible candidates are included so the caller can explain 'why not'.

    Postconditions:
      - Eligible operators appear before ineligible operators in result
      - Eligible operators sorted by descending score
      - Result length equals input operators length
      - Every input operator has exactly one MatchResult in output

    Side effects: none
    Idempotent: no
    """
    ...

def evaluateOperator(
    job: JobMatchInput,
    op: OperatorMatchInput,
) -> MatchResult:
    """
    Evaluates a single operator against a job using hard filters (certifications, categories, distance) and soft scoring (proximity, time overlap, capacity, category richness). NULL skill profile operators are eligible with score 0.5.

    Postconditions:
      - If op.skillProfile is null: eligible=true, score=0.5
      - If missing required certifications: eligible=false, score=0
      - If no category overlap (when required): eligible=false, score=0
      - If distance exceeds service radius: eligible=false, score=0
      - If eligible and no soft signals: score=0.5
      - Score is always in range [0, 1]
      - reasons array always has at least one element

    Side effects: none
    Idempotent: no
    """
    ...

def missingFromSet(
    required: list<string> | undefined,
    held: list<string> | undefined,
) -> list<string>:
    """
    Returns elements from 'required' that are not present in 'held'. Used to check missing certifications.

    Postconditions:
      - If required is undefined or empty: returns empty array
      - Result contains only elements from required that are not in held
      - Result preserves order from required array

    Side effects: none
    Idempotent: no
    """
    ...

def hasOverlap(
    a: list<string>,
    b: list<string>,
) -> boolean:
    """
    Returns true if arrays a and b have at least one common element.

    Postconditions:
      - Returns true iff exists x such that x in a and x in b

    Side effects: none
    Idempotent: no
    """
    ...

def countOverlap(
    a: list<string>,
    b: list<string>,
) -> number:
    """
    Counts how many elements from array b are present in array a.

    Postconditions:
      - Result >= 0
      - Result <= b.length
      - Result is count of elements in b that also appear in a

    Side effects: none
    Idempotent: no
    """
    ...

def bestPreferredWindowOverlap(
    jobStart: Date,
    jobEnd: Date,
    preferred: list<{start: string, end: string}>,
) -> number:
    """
    Calculates the fraction (0..1) of the job's time window that overlaps the operator's best-matching preferred daily window. Compares only HH:MM portions (preferred windows are recurring daily, job window is concrete).

    Postconditions:
      - Result >= 0
      - Result <= 1
      - Returns 0 if no preferred windows or no overlap
      - Returns best (maximum) overlap fraction across all preferred windows

    Side effects: none
    Idempotent: no
    """
    ...

def parseHourMin(
    s: string,
) -> number | null:
    """
    Parses HH:MM time string into minutes since midnight. Returns null if format is invalid.

    Postconditions:
      - Returns null if string does not match pattern /^(\d{1,2}):(\d{2})$/
      - Returns null if parsed hours or minutes are not finite numbers
      - Returns hours * 60 + minutes if valid

    Side effects: none
    Idempotent: no
    """
    ...

def clamp01(
    x: number,
) -> number:
    """
    Clamps a number to the range [0, 1].

    Postconditions:
      - Result >= 0
      - Result <= 1
      - If x < 0: returns 0
      - If x > 1: returns 1
      - If 0 <= x <= 1: returns x

    Side effects: none
    Idempotent: no
    """
    ...

def average(
    xs: list<number>,
) -> number:
    """
    Computes arithmetic mean of an array of numbers. Returns 0 for empty array.

    Postconditions:
      - If xs.length == 0: returns 0
      - Otherwise returns sum(xs) / xs.length

    Side effects: none
    Idempotent: no
    """
    ...

def compareResults(
    a: MatchResult,
    b: MatchResult,
) -> number:
    """
    Comparator function for sorting MatchResults. Eligible candidates come first, then by descending score.

    Postconditions:
      - If a.eligible and not b.eligible: returns negative (a comes first)
      - If b.eligible and not a.eligible: returns positive (b comes first)
      - If both have same eligibility: returns b.score - a.score (descending score)

    Side effects: none
    Idempotent: no
    """
    ...

# ── REQUIRED EXPORTS ──────────────────────────────────
# Your implementation module MUST export ALL of these names
# with EXACTLY these spellings. Tests import them by name.
# __all__ = ['JobMatchInput', 'OperatorMatchInput', 'MatchResult', 'rankCandidates', 'evaluateOperator', 'missingFromSet', 'hasOverlap', 'countOverlap', 'bestPreferredWindowOverlap', 'parseHourMin', 'clamp01', 'average', 'compareResults']
