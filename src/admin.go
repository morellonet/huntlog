package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	googleDocsURL = "https://github.com/morellonet/huntlog/blob/main/docs/RUNBOOK.md#google-oauth"
	appleDocsURL  = "https://github.com/morellonet/huntlog/blob/main/docs/RUNBOOK.md#sign-in-with-apple"
)

type adminUserView struct {
	Name        string `json:"name"`
	Role        string `json:"role"`
	AuthType    string `json:"authType"` // local | oauth
	Google      bool   `json:"google"`
	Apple       bool   `json:"apple"`
	HasPassword bool   `json:"hasPassword"`
	Disabled    bool   `json:"disabled"`
	Comment     string `json:"comment,omitempty"`
	IsSelf      bool   `json:"isSelf"`
}

type authProviderStatus struct {
	Available bool   `json:"available"`
	Label     string `json:"label"`
	DocsURL   string `json:"docsUrl,omitempty"`
}

func (s *server) adminUserToView(u *userEntry, selfName string) adminUserView {
	authType := "local"
	if u.oauthOnly() {
		authType = "oauth"
	}
	return adminUserView{
		Name:        u.Name,
		Role:        u.Role,
		AuthType:    authType,
		Google:      u.Google,
		Apple:       u.Apple,
		HasPassword: !u.oauthOnly(),
		Disabled:    u.Disabled,
		Comment:     u.Comment,
		IsSelf:      strings.EqualFold(u.Name, selfName),
	}
}

func (s *server) authProviderStatuses() map[string]authProviderStatus {
	return map[string]authProviderStatus{
		"local": {
			Available: true,
			Label:     "Local password",
		},
		"google": {
			Available: s.auth.googleEnabled(),
			Label:     "Google Sign-In",
			DocsURL:   googleDocsURL,
		},
		"apple": {
			Available: s.auth.appleEnabled(),
			Label:     "Sign in with Apple",
			DocsURL:   appleDocsURL,
		},
	}
}

func (s *server) handleAdminUsersList(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r)
	set := s.auth.users.forceReload()
	users := make([]adminUserView, 0, len(set.all))
	for _, u := range set.all {
		users = append(users, s.adminUserToView(u, p.Name))
	}
	writable, roReason := s.auth.users.Writable()
	writeJSON(w, map[string]any{
		"users": users,
		"anonymous": map[string]any{
			"enabled":  set.anonymous,
			"present":  set.anonymousPresent,
			"disabled": set.anonymousDisabled,
		},
		"authProviders":  s.authProviderStatuses(),
		"writable":       writable,
		"readOnlyReason": roReason,
		"usersFile":      filepath.Base(s.cfg.UsersFile),
	})
}

type adminUserPayload struct {
	Name     string `json:"name"`
	Role     string `json:"role"`
	AuthType string `json:"authType"` // local | oauth
	Password string `json:"password"`
	Google   bool   `json:"google"`
	Apple    bool   `json:"apple"`
	Disabled bool   `json:"disabled"`
}

func writeUserMutationErr(w http.ResponseWriter, err error) {
	var ie userInputError
	switch {
	case errors.As(err, &ie):
		writeErr(w, http.StatusUnprocessableEntity, ie.Error())
	case errors.Is(err, errUserExists):
		writeErr(w, http.StatusConflict, "A user with that name already exists.")
	case errors.Is(err, errUserNotFound):
		writeErr(w, http.StatusNotFound, "User not found.")
	case errors.Is(err, errLastAdmin):
		writeErr(w, http.StatusConflict, "Cannot remove, disable, or demote the last active admin account.")
	case errors.Is(err, errUsersReadOnly):
		writeErr(w, http.StatusConflict, "users.txt is mounted read-only. Update docker-compose.yml to mount ./config:/config (without :ro) and recreate the container.")
	default:
		serverErr(w, err)
	}
}

func (s *server) handleAdminUserCreate(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r)
	var in adminUserPayload
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Bad request.")
		return
	}
	in.Name = strings.TrimSpace(in.Name)
	created, err := s.auth.users.CreateUser(userMutation{
		Name:     in.Name,
		Role:     in.Role,
		AuthType: in.AuthType,
		Password: in.Password,
		Google:   in.Google,
		Apple:    in.Apple,
		Disabled: in.Disabled,
	})
	if err != nil {
		writeUserMutationErr(w, err)
		return
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "user",
		Action:   "user.create",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "user", ID: created.Name, Label: created.Name},
		Summary:  fmt.Sprintf("Created %s user %s (%s)", created.Role, created.Name, created.providerLabel()),
		Details: map[string]any{
			"role":        created.Role,
			"authType":    created.providerLabel(),
			"google":      created.Google,
			"apple":       created.Apple,
			"hasPassword": !created.oauthOnly(),
			"disabled":    created.Disabled,
		},
	})
	w.WriteHeader(http.StatusCreated)
	writeJSON(w, map[string]any{"user": s.adminUserToView(created, p.Name)})
}

func (s *server) handleAdminUserUpdate(w http.ResponseWriter, r *http.Request) {
	p := principalFrom(r)
	targetName := r.PathValue("name")
	if strings.TrimSpace(targetName) == "" {
		writeErr(w, http.StatusBadRequest, "Missing username.")
		return
	}
	var in adminUserPayload
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Bad request.")
		return
	}
	before, after, pwChanged, err := s.auth.users.UpdateUser(targetName, userMutation{
		Role:     in.Role,
		AuthType: in.AuthType,
		Password: in.Password,
		Google:   in.Google,
		Apple:    in.Apple,
		Disabled: in.Disabled,
	})
	if err != nil {
		writeUserMutationErr(w, err)
		return
	}

	// Keep the acting admin signed in on this browser if they updated their own local password.
	sessionRefreshed := false
	if pwChanged && strings.EqualFold(after.Name, p.Name) && p.Via == "password" && !after.Disabled && !after.oauthOnly() {
		s.auth.setSession(w, after, "password")
		sessionRefreshed = true
	}

	changes := []string{}
	beforeMap := map[string]any{}
	afterMap := map[string]any{}
	if before.Role != after.Role {
		changes = append(changes, "role")
		beforeMap["role"] = before.Role
		afterMap["role"] = after.Role
	}
	if before.providerLabel() != after.providerLabel() {
		changes = append(changes, "auth")
		beforeMap["auth"] = before.providerLabel()
		afterMap["auth"] = after.providerLabel()
	}
	if before.Disabled != after.Disabled {
		changes = append(changes, "disabled")
		beforeMap["disabled"] = before.Disabled
		afterMap["disabled"] = after.Disabled
	}
	if pwChanged {
		changes = append(changes, "password")
	}

	summary := fmt.Sprintf("Updated user %s", after.Name)
	if len(changes) > 0 {
		summary = fmt.Sprintf("Updated user %s (%s)", after.Name, strings.Join(changes, ", "))
	}
	details := map[string]any{
		"changedFields":   changes,
		"passwordChanged": pwChanged,
	}
	if len(beforeMap) > 0 {
		details["before"] = beforeMap
		details["after"] = afterMap
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "user",
		Action:   "user.update",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "user", ID: after.Name, Label: after.Name},
		Summary:  summary,
		Details:  details,
	})

	writeJSON(w, map[string]any{
		"user":             s.adminUserToView(after, p.Name),
		"sessionRefreshed": sessionRefreshed,
	})
}

func (s *server) handleAdminUserDelete(w http.ResponseWriter, r *http.Request) {
	targetName := r.PathValue("name")
	if strings.TrimSpace(targetName) == "" {
		writeErr(w, http.StatusBadRequest, "Missing username.")
		return
	}
	deleted, err := s.auth.users.DeleteUser(targetName)
	if err != nil {
		writeUserMutationErr(w, err)
		return
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "user",
		Action:   "user.delete",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "user", ID: deleted.Name, Label: deleted.Name},
		Summary:  fmt.Sprintf("Deleted %s user %s (%s)", deleted.Role, deleted.Name, deleted.providerLabel()),
		Details: map[string]any{
			"role":     deleted.Role,
			"authType": deleted.providerLabel(),
			"disabled": deleted.Disabled,
		},
	})
	w.WriteHeader(http.StatusNoContent)
}

func (s *server) handleAdminAnonymous(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&in); err != nil {
		writeErr(w, http.StatusBadRequest, "Bad request.")
		return
	}
	wasEnabled, err := s.auth.users.SetAnonymous(in.Enabled)
	if err != nil {
		writeUserMutationErr(w, err)
		return
	}
	state := "disabled"
	if in.Enabled {
		state = "enabled"
	}
	s.audit.LogRequest(r, AuditEvent{
		Category: "user",
		Action:   "anonymous.update",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "user", ID: "anonymous", Label: "anonymous"},
		Summary:  fmt.Sprintf("Set anonymous guest access to %s", state),
		Details: map[string]any{
			"before": map[string]bool{"enabled": wasEnabled},
			"after":  map[string]bool{"enabled": in.Enabled},
		},
	})
	writeJSON(w, map[string]any{"enabled": in.Enabled})
}

func parseAuditQueryFromRequest(r *http.Request) AuditQuery {
	q := r.URL.Query()
	limit, _ := strconv.Atoi(q.Get("limit"))
	offset, _ := strconv.Atoi(q.Get("offset"))
	return AuditQuery{
		Category: strings.TrimSpace(q.Get("category")),
		Action:   strings.TrimSpace(q.Get("action")),
		Actor:    strings.TrimSpace(q.Get("actor")),
		Outcome:  strings.TrimSpace(q.Get("outcome")),
		Q:        strings.TrimSpace(q.Get("q")),
		From:     strings.TrimSpace(q.Get("from")),
		To:       strings.TrimSpace(q.Get("to")),
		Limit:    limit,
		Offset:   offset,
	}
}

func (s *server) handleAdminAuditList(w http.ResponseWriter, r *http.Request) {
	res, err := s.audit.Query(parseAuditQueryFromRequest(r))
	if err != nil {
		serverErr(w, err)
		return
	}
	writeJSON(w, res)
}

func (s *server) handleAdminAuditDownload(w http.ResponseWriter, r *http.Request) {
	format := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("format")))
	if format == "" {
		format = "jsonl"
	}
	includeAll := r.URL.Query().Get("all") == "1" || strings.EqualFold(r.URL.Query().Get("all"), "true")
	dateStamp := time.Now().UTC().Format("2006-01-02")

	w.Header().Set("Cache-Control", "no-store")
	switch format {
	case "jsonl", "log":
		w.Header().Set("Content-Type", "application/x-ndjson; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="huntlog-audit-%s.jsonl"`, dateStamp))
		if err := s.audit.WriteRawJSONL(w, includeAll); err != nil {
			serverErr(w, err)
			return
		}
	case "csv":
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="huntlog-audit-%s.csv"`, dateStamp))
		if err := s.audit.WriteCSV(w, parseAuditQueryFromRequest(r)); err != nil {
			serverErr(w, err)
			return
		}
	default:
		writeErr(w, http.StatusBadRequest, "Format must be jsonl or csv.")
		return
	}

	s.audit.LogRequest(r, AuditEvent{
		Category: "audit",
		Action:   "audit.download",
		Outcome:  "success",
		Target:   &AuditTarget{Type: "audit", Label: format},
		Summary:  fmt.Sprintf("Downloaded audit log (%s)", format),
		Details:  map[string]any{"format": format, "includeRotated": includeAll},
	})
}
