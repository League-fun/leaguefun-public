package handlers

import (
	"net/http"
	"net/mail"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/gin-gonic/gin"
)

// HandleCreateAdmin provisions credentials for an invited operator. TOTP enrollment remains mandatory.
func (a *AdminAuth) HandleCreateAdmin(c *gin.Context) {
	if !a.available(c) {
		return
	}
	session, actor, ok := a.sessionUser(c)
	if !ok {
		return
	}
	if !session.TOTPVerified || actor.TOTPEnrolledAt == nil {
		c.JSON(http.StatusForbidden, gin.H{"error": "Complete authenticator verification first"})
		return
	}
	var req struct {
		Email string `json:"email"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enter a valid email address"})
		return
	}
	email := strings.ToLower(strings.TrimSpace(req.Email))
	address, err := mail.ParseAddress(email)
	if err != nil || address.Address != email || len(email) > 254 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enter a valid email address"})
		return
	}
	if !a.limiter.Allow("create-admin|" + actor.ID.String()) {
		c.JSON(http.StatusTooManyRequests, gin.H{"error": "Too many requests. Try again later."})
		return
	}
	password, err := adminauth.GeneratePassword()
	if err != nil {
		c.Error(err)
		return
	}
	hash, err := adminauth.HashPassword(password)
	if err != nil {
		c.Error(err)
		return
	}
	err = a.store.WithTx(c.Request.Context(), func(tx store.Store) error {
		user, err := tx.AdminUser().Create(c.Request.Context(), email, hash)
		if err != nil {
			return err
		}
		detail := "admin_id=" + user.ID.String()
		return tx.AdminAudit().Insert(c.Request.Context(), models.AdminAuditLog{
			AdminName: actor.Email, Action: "create_admin", Detail: &detail,
		})
	})
	if err != nil {
		if store.IsUniqueViolation(err) {
			c.JSON(http.StatusConflict, gin.H{"error": "An admin account already exists for this email"})
			return
		}
		c.Error(err)
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusCreated, gin.H{"email": email, "initial_password": password})
}
