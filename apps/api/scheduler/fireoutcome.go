package main

// maxFireReason bounds what a fire row records about a failure. An RPC error
// can carry a whole response body, and this column is read by an operator
// deciding whether to mint the wave by hand.
const maxFireReason = 500

// fireOutcomeReason renders a mint failure for scheduled_job_fires.reason.
func fireOutcomeReason(err error) string {
	if err == nil {
		return ""
	}
	msg := err.Error()
	if len(msg) > maxFireReason {
		return msg[:maxFireReason] + "…"
	}
	return msg
}
