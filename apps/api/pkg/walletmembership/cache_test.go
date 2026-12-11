package walletmembership

import (
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestCache_GetMiss_AbsentKey(t *testing.T) {
	c := newCache()
	if _, ok := c.get("nobody"); ok {
		t.Fatal("expected miss on absent key")
	}
}

func TestCache_GetHit_WithinTTL(t *testing.T) {
	c := newCache()
	now := time.Now()
	c.now = func() time.Time { return now }
	c.set("did-1", []string{"0xa", "0xb"})

	c.now = func() time.Time { return now.Add(CacheTTL - time.Second) }
	set, ok := c.get("did-1")
	if !ok {
		t.Fatal("expected hit within TTL")
	}
	if len(set) != 2 || set[0] != "0xa" || set[1] != "0xb" {
		t.Fatalf("unexpected set: %v", set)
	}
}

func TestCache_GetMiss_Expired(t *testing.T) {
	c := newCache()
	now := time.Now()
	c.now = func() time.Time { return now }
	c.set("did-1", []string{"0xa"})

	c.now = func() time.Time { return now.Add(CacheTTL + time.Second) }
	if _, ok := c.get("did-1"); ok {
		t.Fatal("expected miss after TTL expiry")
	}
}

func TestCache_SetEvictsAtMaxSize(t *testing.T) {
	c := newCache()
	base := time.Now()
	c.now = func() time.Time { return base }

	for i := 0; i < CacheMaxSize; i++ {
		c.set(models.UserID(itoa(i)), []string{"0x" + itoa(i)})
	}
	if len(c.m) != CacheMaxSize {
		t.Fatalf("expected len == CacheMaxSize (%d), got %d", CacheMaxSize, len(c.m))
	}

	// One more insert must not grow the map past CacheMaxSize.
	c.set("overflow", []string{"0xoverflow"})
	if len(c.m) > CacheMaxSize {
		t.Fatalf("cache grew past CacheMaxSize: len=%d", len(c.m))
	}
}

func TestCache_SetEvictsEarliestExpiry(t *testing.T) {
	c := newCache()
	base := time.Now()

	// Fill to capacity with strictly increasing expiry times, so the FIRST
	// entry inserted has the earliest expiresAt.
	for i := 0; i < CacheMaxSize; i++ {
		t := base.Add(time.Duration(i) * time.Millisecond)
		c.now = func() time.Time { return t }
		c.set(models.UserID(itoa(i)), []string{"0x" + itoa(i)})
	}

	c.now = func() time.Time { return base.Add(time.Duration(CacheMaxSize) * time.Millisecond) }
	c.set("newcomer", []string{"0xnew"})

	if _, ok := c.get(models.UserID(itoa(0))); ok {
		t.Fatal("expected the earliest-expiry entry (did 0) to have been evicted")
	}
	if _, ok := c.get("newcomer"); !ok {
		t.Fatal("expected the newly inserted entry to be present")
	}
}

func TestCache_Invalidate(t *testing.T) {
	c := newCache()
	c.set("did-1", []string{"0xa"})
	c.invalidate("did-1")
	if _, ok := c.get("did-1"); ok {
		t.Fatal("expected miss immediately after invalidate")
	}
}

func TestCache_Invalidate_UnknownKey_NoPanic(t *testing.T) {
	c := newCache()
	c.invalidate("nobody-here")
}

func TestCache_GetReturnsCopy(t *testing.T) {
	c := newCache()
	c.set("did-1", []string{"0xa", "0xb"})

	set, ok := c.get("did-1")
	if !ok {
		t.Fatal("expected hit")
	}
	set[0] = "corrupted"

	set2, ok := c.get("did-1")
	if !ok {
		t.Fatal("expected hit")
	}
	if set2[0] != "0xa" {
		t.Fatalf("cached entry was mutated via returned slice: %v", set2)
	}
}

func TestCache_ConcurrentAccess_Race(t *testing.T) {
	c := newCache()
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(3)
		i := i
		go func() {
			defer wg.Done()
			c.set(models.UserID(itoa(i%20)), []string{"0x" + itoa(i)})
		}()
		go func() {
			defer wg.Done()
			c.get(models.UserID(itoa(i % 20)))
		}()
		go func() {
			defer wg.Done()
			c.invalidate(models.UserID(itoa(i % 20)))
		}()
	}
	wg.Wait()
}

// itoa is a tiny local decimal formatter so this test file needs no extra
// import beyond what's already here.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
