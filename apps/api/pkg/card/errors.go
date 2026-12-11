package card

// Codes are the only card failure text a player or a log sees.
const (
	CodeUnavailable         = "card_unavailable"
	CodeOff                 = "card_off"
	CodePairUnavailable     = "card_pair_unavailable"
	CodeCustomerUnsupported = "card_customer_unsupported"
	CodeNotFound            = "card_purchase_not_found"
	CodeConflict            = "card_purchase_conflict"
	CodeBusy                = "card_busy"
	CodeProvider            = "card_provider"
	// The three below are configuration faults, kept apart so a refusal names its cause.
	CodeSignature  = "card_signature"
	CodeReturnURL  = "card_return_url"
	CodeCustomerIP = "card_customer_ip"
)

// Error carries a fixed code for the player and a reason for the log: a
// provider details.code, an HTTP status, or a local category. Never provider text.
type Error struct {
	Code   string
	Reason string
}

func (e *Error) Error() string { return e.Code + ": " + e.Reason }

func providerFailure(reason string) error { return &Error{Code: CodeProvider, Reason: reason} }
