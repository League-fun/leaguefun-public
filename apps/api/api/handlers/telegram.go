package handlers

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/telegram"
)

// HandleTelegramWebhook implements POST /telegram/webhook — the ONLY writer
// of telegram_chats, and the receiving half of "announce to every group the
// bot is in": Telegram calls this every time the bot's own membership in a
// chat changes (added, promoted, restricted, removed), because SetWebhook
// registered ONLY that event type.
//
// Deliberately minimal in what it reads. This handler never looks at message
// content — it can't, because it was never asked for it — so a compromised
// or misbehaving caller here can, at worst, make the audience list wrong; it
// can never expose what anyone said in a group.
//
// Status codes:
//
//	200 — always, once the caller is authenticated, whether or not the update
//	      carried anything actionable. Telegram retries a webhook that answers
//	      anything else, and there is nothing here worth a retry: an
//	      unrecognised update shape is not an error, just not the one event
//	      type this endpoint subscribed to.
//	401 — missing or wrong X-Telegram-Bot-Api-Secret-Token
func (app *App) HandleTelegramWebhook(c *gin.Context) {
	if !telegram.VerifyWebhookSecret(c.GetHeader("X-Telegram-Bot-Api-Secret-Token"), app.TelegramWebhookSecret) {
		c.Status(http.StatusUnauthorized)
		return
	}

	var update telegram.Update
	if err := c.ShouldBindJSON(&update); err != nil || update.MyChatMember == nil {
		// Malformed body, or an update type we didn't ask for slipping through
		// (defense in depth against a webhook registered by hand with the
		// wrong allowed_updates). Neither is Telegram's fault to retry.
		c.Status(http.StatusOK)
		return
	}

	chat := update.MyChatMember.Chat
	if !telegram.IsGroupChat(chat.Type) {
		// A private (1:1) chat or a channel. Neither is "a group chat the bot
		// is in" for this feature — see models.TelegramChat's doc comment.
		c.Status(http.StatusOK)
		return
	}

	ctx := c.Request.Context()
	eventAt := update.MyChatMember.EventAt()
	if telegram.IsActiveMembership(update.MyChatMember.NewChatMember) {
		if err := app.store.Telegram().UpsertChat(ctx, chat.ID, chat.Type, chat.Title, eventAt); err != nil {
			c.Error(err)
			return
		}
	} else {
		if err := app.store.Telegram().RemoveChat(ctx, chat.ID, eventAt); err != nil {
			c.Error(err)
			return
		}
	}

	c.Status(http.StatusOK)
}
