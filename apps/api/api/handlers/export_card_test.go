package handlers

func ResetCardFaultThrottleForTest() {
	cardFaultReported.Range(func(key, _ any) bool {
		cardFaultReported.Delete(key)
		return true
	})
}
