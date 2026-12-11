package gormstore

import "gorm.io/gorm"

// SetInviteSweepBatch lowers the sweep batch for one test and returns the undo.
func SetInviteSweepBatch(n int) (undo func()) {
	prev := inviteSweepBatch
	inviteSweepBatch = n
	return func() { inviteSweepBatch = prev }
}

// RepostLockKey is the advisory lock key that LockRepostPosts takes.
const RepostLockKey = repostLockKey

// LockRepostPosts takes the repost lock a claim takes.
func LockRepostPosts(tx *gorm.DB, shared bool) error { return lockRepostPosts(tx, shared) }
