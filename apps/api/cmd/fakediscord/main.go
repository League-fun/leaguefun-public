package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"sort"
	"strings"
	"sync"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
)

type fakeMember struct {
	UserID string   `json:"user_id"`
	Roles  []string `json:"roles"`
}

type fakeGuild struct {
	Name      string            `json:"name"`
	Icon      string            `json:"icon,omitempty"`
	Roles     []discord.Role    `json:"roles"`
	Channels  []discord.Channel `json:"channels"`
	BotMember fakeMember        `json:"bot_member"`
	Members   []fakeMember      `json:"members"`
}

const fakeBotUserID = "92345678901234567"

type fakeServer struct {
	mu             sync.RWMutex
	guilds         map[string]fakeGuild
	memberFailures map[string]bool
	messages       []map[string]any
	nextID         int
}

func newHandler() http.Handler {
	s := &fakeServer{guilds: make(map[string]fakeGuild), memberFailures: make(map[string]bool), nextID: 1}
	return http.HandlerFunc(s.serveHTTP)
}

func (s *fakeServer) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	path := strings.Trim(r.URL.Path, "/")
	parts := strings.Split(path, "/")
	// Real Discord answers 400 to a GET that carries a body, even "null".
	if r.Method == http.MethodGet && r.ContentLength != 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"message": "400: Bad Request"})
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/healthz":
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	case r.Method == http.MethodPost && r.URL.Path == "/_control/reset":
		s.mu.Lock()
		s.guilds = make(map[string]fakeGuild)
		s.memberFailures = make(map[string]bool)
		s.messages = nil
		s.nextID = 1
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodGet && r.URL.Path == "/_control/messages":
		s.listMessages(w, r.URL.Query().Get("channel_id"))
	case len(parts) == 3 && parts[0] == "_control" && parts[1] == "guilds" && r.Method == http.MethodPut:
		s.putGuild(w, parts[2], r)
	case len(parts) == 3 && parts[0] == "_control" && parts[1] == "guilds" && r.Method == http.MethodDelete:
		s.mu.Lock()
		delete(s.guilds, parts[2])
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 4 && parts[0] == "_control" && parts[1] == "guilds" && parts[3] == "member-error" && r.Method == http.MethodPost:
		s.mu.Lock()
		s.memberFailures[parts[2]] = true
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case len(parts) == 4 && parts[0] == "_control" && parts[1] == "guilds" && parts[3] == "member-error" && r.Method == http.MethodDelete:
		s.mu.Lock()
		delete(s.memberFailures, parts[2])
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	case r.Method == http.MethodGet && r.URL.Path == "/users/@me/guilds":
		s.listGuilds(w)
	case r.Method == http.MethodGet && r.URL.Path == "/users/@me":
		writeJSON(w, http.StatusOK, discord.User{ID: fakeBotUserID})
	case len(parts) == 3 && parts[0] == "guilds" && parts[2] == "roles" && r.Method == http.MethodGet:
		s.guildRoles(w, parts[1])
	case len(parts) == 3 && parts[0] == "guilds" && parts[2] == "channels" && r.Method == http.MethodGet:
		s.guildChannels(w, parts[1])
	case len(parts) == 4 && parts[0] == "guilds" && parts[2] == "members" && r.Method == http.MethodGet:
		s.guildMember(w, parts[1], parts[3])
	case len(parts) == 3 && parts[0] == "channels" && parts[2] == "invites" && r.Method == http.MethodPost:
		s.createInvite(w, parts[1])
	case len(parts) == 3 && parts[0] == "channels" && parts[2] == "messages" && r.Method == http.MethodPost:
		s.postMessage(w, parts[1], r)
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	}
}

func (s *fakeServer) putGuild(w http.ResponseWriter, id string, r *http.Request) {
	var guild fakeGuild
	if err := json.NewDecoder(r.Body).Decode(&guild); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON"})
		return
	}
	s.mu.Lock()
	s.guilds[id] = guild
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]string{"id": id})
}

func (s *fakeServer) listGuilds(w http.ResponseWriter) {
	s.mu.RLock()
	ids := make([]string, 0, len(s.guilds))
	for id := range s.guilds {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	guilds := make([]discord.Guild, 0, len(ids))
	for _, id := range ids {
		g := s.guilds[id]
		guilds = append(guilds, discord.Guild{ID: id, Name: g.Name, Icon: g.Icon})
	}
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, guilds)
}

func (s *fakeServer) guildRoles(w http.ResponseWriter, id string) {
	s.mu.RLock()
	guild, ok := s.guilds[id]
	s.mu.RUnlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "guild not found"})
		return
	}
	writeJSON(w, http.StatusOK, guild.Roles)
}

func (s *fakeServer) guildChannels(w http.ResponseWriter, id string) {
	s.mu.RLock()
	guild, ok := s.guilds[id]
	s.mu.RUnlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "guild not found"})
		return
	}
	writeJSON(w, http.StatusOK, guild.Channels)
}

func (s *fakeServer) guildMember(w http.ResponseWriter, guildID, userID string) {
	s.mu.RLock()
	guild, ok := s.guilds[guildID]
	fail := s.memberFailures[guildID]
	s.mu.RUnlock()
	if fail {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "member lookup failed"})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "guild not found"})
		return
	}
	if userID == fakeBotUserID && guild.BotMember.UserID != "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"user": map[string]string{"id": guild.BotMember.UserID}, "roles": guild.BotMember.Roles,
		})
		return
	}
	for _, member := range guild.Members {
		if member.UserID == userID {
			writeJSON(w, http.StatusOK, map[string]any{
				"user":  map[string]string{"id": member.UserID},
				"roles": member.Roles,
			})
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]string{"error": "member not found"})
}

func (s *fakeServer) createInvite(w http.ResponseWriter, channelID string) {
	if !s.channelExists(channelID) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"code": "invite-" + channelID})
}

func (s *fakeServer) postMessage(w http.ResponseWriter, channelID string, r *http.Request) {
	if !s.channelExists(channelID) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "channel not found"})
		return
	}
	var message map[string]any
	if err := json.NewDecoder(r.Body).Decode(&message); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON"})
		return
	}
	s.mu.Lock()
	id := fmt.Sprintf("%017d", s.nextID)
	s.nextID++
	message["id"] = id
	message["channel_id"] = channelID
	s.messages = append(s.messages, message)
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]string{"id": id})
}

func (s *fakeServer) channelExists(channelID string) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, guild := range s.guilds {
		for _, channel := range guild.Channels {
			if channel.ID == channelID {
				return true
			}
		}
	}
	return false
}

func (s *fakeServer) listMessages(w http.ResponseWriter, channelID string) {
	s.mu.RLock()
	messages := make([]map[string]any, 0, len(s.messages))
	for _, message := range s.messages {
		if channelID == "" || message["channel_id"] == channelID {
			messages = append(messages, message)
		}
	}
	s.mu.RUnlock()
	writeJSON(w, http.StatusOK, messages)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.WriteHeader(status)
	if status != http.StatusNoContent {
		_ = json.NewEncoder(w).Encode(value)
	}
}

func main() {
	log.Print("fake Discord listening on :8090")
	if err := http.ListenAndServe(":8090", newHandler()); err != nil {
		log.Fatal(err)
	}
}
