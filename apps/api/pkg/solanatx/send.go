package solanatx

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"time"
)

var (
	// ErrExpired means the cluster did not confirm the transaction before its
	// blockhash expired. The transaction outcome remains unknown.
	ErrExpired = errors.New("Solana transaction expired unconfirmed")
	// ErrFailed means the cluster executed the transaction and it failed.
	ErrFailed = errors.New("Solana transaction failed")
)

// SendAndConfirm signs instructions with payer and resends the same signed
// bytes until the cluster confirms them or their blockhash expires. A resend
// has the same signature, so the transaction executes at most once.
func (r *RPC) SendAndConfirm(ctx context.Context, payer ed25519.PrivateKey, instructions ...Instruction) (Signature, error) {
	blockhash, lastValid, err := r.LatestBlockhash(ctx, Confirmed)
	if err != nil {
		return Signature{}, err
	}
	message, err := CompileLegacy(PublicKeyOf(payer), instructions, blockhash)
	if err != nil {
		return Signature{}, err
	}
	transaction := NewTransaction(message)
	if err := transaction.Sign(payer); err != nil {
		return Signature{}, err
	}
	wire, err := transaction.Serialize()
	if err != nil {
		return Signature{}, err
	}
	signature := transaction.ID()
	if _, err := r.SendTransaction(ctx, wire, false); err != nil {
		return signature, err
	}
	for {
		_, done, err := r.settled(ctx, signature)
		if done || err != nil {
			return signature, err
		}
		height, err := r.BlockHeight(ctx, Confirmed)
		if err != nil {
			return signature, err
		}
		if height > lastValid {
			// The transaction can land after the status read above and before
			// the height read, so only a second read proves it absent.
			status, done, err := r.settled(ctx, signature)
			if done || err != nil {
				return signature, err
			}
			if status == nil {
				return signature, ErrExpired
			}
			// Processed but not confirmed: it confirms or its fork dies, and
			// then the status goes away.
		} else if _, err := r.SendTransaction(ctx, wire, true); err != nil {
			return signature, err
		}
		select {
		case <-ctx.Done():
			return signature, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// settled reads the signature's status. done is true once the cluster has
// confirmed it, with ErrFailed if it executed and failed.
func (r *RPC) settled(ctx context.Context, signature Signature) (*SignatureStatus, bool, error) {
	statuses, err := r.SignatureStatuses(ctx, []Signature{signature})
	if err != nil {
		return nil, false, err
	}
	status := statuses[0]
	if status == nil || status.ConfirmationStatus == "processed" {
		return status, false, nil
	}
	if status.Failed() {
		return status, true, fmt.Errorf("%w: %s: %s", ErrFailed, signature, status.Err)
	}
	return status, true, nil
}
