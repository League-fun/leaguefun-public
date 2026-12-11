package handlers

import (
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/webpush"
)

// HandleListNotifications implements GET /notifications.
//
// Auth-gated by mw.Authenticated(). Defaults to unread-only; pass
// ?include_read=true to include the full history (newest-first either way).
//
// Status codes:
//
//	200 — list (possibly empty)
//	400 — include_read is present but neither "true" nor "false"
//	401 — no JWT (defensive — middleware enforces)
//	500 — DB transport
func (app *App) HandleListNotifications(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	includeRead := false
	switch c.Query("include_read") {
	case "", "false":
		includeRead = false
	case "true":
		includeRead = true
	default:
		c.JSON(http.StatusBadRequest, gin.H{"error": "include_read must be \"true\" or \"false\""})
		return
	}

	rows, err := app.store.Notification().ListByUser(c.Request.Context(), userID, includeRead)
	if err != nil {
		c.Error(err)
		return
	}

	out := make([]apimodels.NotificationResponse, len(rows))
	for i, n := range rows {
		out[i] = apimodels.NotificationResponse{
			ID:        n.ID,
			Type:      n.Type,
			Payload:   json.RawMessage(n.Payload),
			CreatedAt: n.CreatedAt,
			ReadAt:    n.ReadAt,
		}
	}
	c.JSON(http.StatusOK, out)
}

// HandleMarkNotificationRead implements POST /notifications/{id}/read.
//
// Idempotent: repeated calls preserve the original read_at. The MarkRead query
// is scoped to (id, user_id) so guessing another user's UUIDs returns 404
// (indistinguishable from "doesn't exist" — no existence leak across users).
//
// Status codes:
//
//	200 — marked, or was already marked, or already read
//	400 — id is not a valid UUID
//	401 — no JWT
//	404 — no notification with this id belongs to the caller
//	500 — DB transport
func (app *App) HandleMarkNotificationRead(c *gin.Context) {
	idStr := c.Param("id")
	id, err := uuid.Parse(idStr)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid notification ID"})
		return
	}

	userID, ok := authUserID(c)
	if !ok {
		return
	}

	// MarkRead returns RowsAffected=0 for both "already read" and "not yours
	// / doesn't exist". Disambiguate via GetByID to give the caller a useful
	// 404 vs 200 (and to avoid leaking another user's notification existence).
	affected, err := app.store.Notification().MarkRead(c.Request.Context(), id, userID)
	if err != nil {
		c.Error(err)
		return
	}
	if affected == 0 {
		n, err := app.store.Notification().GetByID(c.Request.Context(), id)
		if err != nil {
			if app.store.IsErrNotFound(err) {
				c.JSON(http.StatusNotFound, gin.H{"error": "Notification not found"})
				return
			}
			c.Error(err)
			return
		}
		if n.UserID != userID {
			// Foreign notification — same 404 as "doesn't exist" to avoid leak.
			c.JSON(http.StatusNotFound, gin.H{"error": "Notification not found"})
			return
		}
		// Belongs to caller but was already read — idempotent 200.
	}

	c.Status(http.StatusOK)
}

/* ------------------------------- web push -------------------------------- */

// HandleGetPushStatus implements GET /notifications/push — everything the
// notification settings screen needs in ONE request: whether this deployment
// can send push at all, the key a browser needs to subscribe, how many of the
// caller's browsers are registered, and every per-type switch.
//
// One endpoint rather than three because the screen is useless with a partial
// answer: a switch rendered before the "is push even supported here?" reply
// lands is a switch that may have to disappear again.
//
// Status codes:
//
//	200 — always, including when push is unconfigured (Supported=false)
//	401 — no JWT
//	500 — DB transport
func (app *App) HandleGetPushStatus(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	// No usable key means no push, and preferences gate push only — so there is
	// nothing here worth two DB round trips. Answering immediately also keeps
	// this endpoint callable on a deployment whose VAPID config is broken,
	// which is exactly when the client needs a straight "unsupported".
	if app.VAPIDPublicKey == "" {
		c.JSON(http.StatusOK, apimodels.PushStatusResponse{
			Supported: false,
			// Never nil: a JSON `null` here would make the client's
			// `preferences.map` throw where an empty list renders nothing.
			Preferences: []apimodels.NotificationPreferenceResponse{},
		})
		return
	}

	stored, err := app.store.Push().ListPreferences(c.Request.Context(), userID)
	if err != nil {
		c.Error(err)
		return
	}
	overrides := make(map[models.NotificationType]bool, len(stored))
	for _, p := range stored {
		overrides[p.Type] = p.PushEnabled
	}

	// Every KNOWN type, in the server's declared order — the client renders
	// this list as-is, so a new notification type gets a switch for free.
	prefs := make([]apimodels.NotificationPreferenceResponse, 0, len(models.NotificationTypes))
	for _, t := range models.NotificationTypes {
		enabled, isSet := overrides[t]
		prefs = append(prefs, apimodels.NotificationPreferenceResponse{
			Type: t,
			// Default ON. Absence of a row means "never touched", not "off".
			PushEnabled: !isSet || enabled,
		})
	}

	subs, err := app.store.Push().ListSubscriptions(c.Request.Context(), userID)
	if err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.PushStatusResponse{
		Supported:      true,
		VAPIDPublicKey: app.VAPIDPublicKey,
		Devices:        len(subs),
		Preferences:    prefs,
	})
}

// HandleSubscribePush implements POST /notifications/push/subscribe.
//
// Idempotent by endpoint: the same browser can post the same subscription
// again — re-enabling after the server pruned its row, or a second account
// signing in on this device — so a repeat is an update, never a duplicate and
// never an error.
//
// The keys are VALIDATED here, not merely length-checked. A p256dh that is not
// a point on P-256 makes every future send to this row fail inside the
// encryptor — a row that is impossible to deliver to should never be stored,
// and the caller is the only party who can still fix it.
//
// Status codes:
//
//	201 — registered (or refreshed)
//	400 — malformed body, or keys that are not valid RFC 8291 material
//	401 — no JWT
//	503 — this deployment has no VAPID key, so a subscription would be useless
//	500 — DB transport
func (app *App) HandleSubscribePush(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	if app.VAPIDPublicKey == "" {
		// Storing the row would be worse than refusing it: the browser would
		// believe it is subscribed and never retry.
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Push notifications are not available"})
		return
	}

	var req apimodels.PushSubscribeRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid subscription: " + err.Error()})
		return
	}
	// The player chooses this URL and the server POSTs to it later. Every real
	// push service is a public https host. The message is fixed text: the
	// endpoint path is a credential and must not come back in an error.
	if err := webpush.ValidateEndpoint(req.Endpoint); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Push endpoint must be a public https URL"})
		return
	}
	if err := webpush.ValidateSubscriptionKeys(req.Keys.P256dh, req.Keys.Auth); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid subscription keys"})
		return
	}

	// The user agent is diagnostics only, so it is truncated rather than
	// validated — it is attacker-controlled and must not become an unbounded
	// column.
	userAgent := c.Request.UserAgent()
	if len(userAgent) > 300 {
		userAgent = userAgent[:300]
	}

	if _, err := app.store.Push().UpsertSubscription(c.Request.Context(), models.PushSubscription{
		UserID:    userID,
		Endpoint:  req.Endpoint,
		P256dh:    req.Keys.P256dh,
		Auth:      req.Keys.Auth,
		UserAgent: userAgent,
	}); err != nil {
		c.Error(err)
		return
	}

	c.Status(http.StatusCreated)
}

// HandleUnsubscribePush implements POST /notifications/push/unsubscribe —
// "turn push off on this device".
//
// Always 204, even when nothing was deleted. The client's goal is a state, not
// a transaction: a browser whose subscription the server never knew about is
// already in the state the caller asked for, and a 404 would only invite a
// retry loop over an endpoint that is (correctly) not there.
//
// Status codes:
//
//	204 — this endpoint is not registered to the caller any more
//	400 — malformed body
//	401 — no JWT
//	500 — DB transport
func (app *App) HandleUnsubscribePush(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req apimodels.PushUnsubscribeRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request: " + err.Error()})
		return
	}

	// Scoped to the caller: an endpoint string learned elsewhere must not be
	// usable to silence somebody else's notifications.
	if _, err := app.store.Push().DeleteSubscription(c.Request.Context(), userID, req.Endpoint); err != nil {
		c.Error(err)
		return
	}
	c.Status(http.StatusNoContent)
}

// HandleUpdateNotificationPreference implements PUT /notifications/preferences
// — one switch per call.
//
// Per-switch rather than a whole-object PUT because the settings screen flips
// one at a time, and a full-object write would make two devices open on the
// page silently overwrite each other's changes.
//
// Preferences gate PUSH only; the inbox always receives everything — see
// models.NotificationPreference for why.
//
// Status codes:
//
//	200 — stored
//	400 — malformed body, or an unknown notification type
//	401 — no JWT
//	500 — DB transport
func (app *App) HandleUpdateNotificationPreference(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req apimodels.UpdateNotificationPreferenceRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid request: " + err.Error()})
		return
	}
	// An unknown type is rejected rather than stored: a preference row nothing
	// will ever read is a silent typo, and the user would see a switch that
	// appears to work and changes nothing.
	if !models.IsKnownNotificationType(req.Type) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Unknown notification type"})
		return
	}

	if err := app.store.Push().SetPreference(c.Request.Context(), userID, req.Type, *req.PushEnabled); err != nil {
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, apimodels.NotificationPreferenceResponse{
		Type:        req.Type,
		PushEnabled: *req.PushEnabled,
	})
}
