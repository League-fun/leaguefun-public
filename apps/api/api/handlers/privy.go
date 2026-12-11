package handlers

import (
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/golang-jwt/jwt/v5"
)

/* parseECDSAPublicKey decodes a base64-encoded PKIX ECDSA public key */
func parseECDSAPublicKey(b64Key string) (*ecdsa.PublicKey, error) {
	keyBytes, err := base64.StdEncoding.DecodeString(b64Key)
	if err != nil {
		return nil, fmt.Errorf("failed to decode key: %w", err)
	}

	publicKey, err := x509.ParsePKIXPublicKey(keyBytes)
	if err != nil {
		return nil, fmt.Errorf("failed to parse key: %w", err)
	}

	ecdsaKey, ok := publicKey.(*ecdsa.PublicKey)
	if !ok {
		return nil, fmt.Errorf("key is not an ECDSA public key")
	}

	return ecdsaKey, nil
}

/* verifyWithKey attempts to parse and verify a JWT using the given ECDSA public key */
func verifyWithKey(accessToken string, key *ecdsa.PublicKey) (*jwt.Token, error) {
	keyFunc := func(token *jwt.Token) (any, error) {
		if token.Method.Alg() != "ES256" {
			return nil, fmt.Errorf("unexpected JWT signing method=%v", token.Header["alg"])
		}
		return key, nil
	}

	return jwt.Parse(accessToken, keyFunc)
}

/* validateClaims checks aud, iss, exp, and sub claims on a verified JWT */
func validateClaims(token *jwt.Token, appID string) (models.UserID, error) {
	claims, ok := token.Claims.(jwt.MapClaims)
	if !ok {
		return "", errors.New("JWT does not have all the necessary claims")
	}

	aud, ok := claims["aud"].(string)
	if !ok || aud != appID {
		return "", errors.New("aud claim must be the correct Privy App ID")
	}

	iss, ok := claims["iss"].(string)
	if !ok || iss != "privy.io" {
		return "", errors.New("iss claim must be 'privy.io'")
	}

	exp, ok := claims["exp"].(float64)
	if !ok {
		return "", errors.New("exp claim is missing or invalid")
	} else if int64(exp) < time.Now().Unix() {
		return "", errors.New("token is expired")
	}

	userID, ok := claims["sub"].(models.UserID)
	if !ok || userID == "" {
		return "", errors.New("sub claim is missing or invalid")
	}

	return userID, nil
}

/* VerifyPrivyAccessToken verifies a Privy access token locally.
 * It tries the primary verificationKey first, then falls back to testVerificationKey
 * if non-empty (for automated testing with self-signed JWTs). Returns the user ID
 * (sub claim) from the token.
 */
func VerifyPrivyAccessToken(accessToken, appID, verificationKey, testVerificationKey string) (models.UserID, error) {
	primaryKey, err := parseECDSAPublicKey(verificationKey)
	if err != nil {
		return "", fmt.Errorf("failed to parse verification key: %w", err)
	}

	token, err := verifyWithKey(accessToken, primaryKey)
	if err == nil {
		return validateClaims(token, appID)
	}

	if testVerificationKey == "" {
		return "", fmt.Errorf("JWT signature is invalid: %w", err)
	}

	testPublicKey, testKeyErr := parseECDSAPublicKey(testVerificationKey)
	if testKeyErr != nil {
		return "", fmt.Errorf("failed to parse test verification key: %w", err)
	}

	token, testVerifyErr := verifyWithKey(accessToken, testPublicKey)
	if testVerifyErr != nil {
		return "", fmt.Errorf("JWT signature is invalid: %w", err)
	}

	return validateClaims(token, appID)
}
