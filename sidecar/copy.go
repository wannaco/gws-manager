package main

// POST /gmail/copy -- copy one message between two mailboxes, byte for byte.
//
// Why this is in Go: PocketBase's JS runtime cannot reliably send a binary
// request body, and a mail archive must preserve the original bytes (including
// 8-bit attachments). The JS worker passes access tokens in the request, so this
// endpoint is loopback-only like the signer.
//
//   in : {"srcToken","dstToken","srcUser","dstUser","messageId","labelMap":{src:dst,"*":dst}}
//        labelMap maps the message's own label ids to labels in the destination;
//        the special key "*" is applied to every message.
//   out: 200 {"ok":true,"dstId":"...","bytes":N,"srcLabelIds":[...]}
//        4xx/5xx {"ok":false,"status":429,"reason":"userRateLimitExceeded","message":"...","retryAfter":30}
//
// The message is read with format=raw and inserted with messages.insert
// (uploadType=multipart, internalDateSource=dateHeader), which is like IMAP APPEND:
// no spam classification, no sending, the original Date header kept.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type copyRequest struct {
	SrcToken  string            `json:"srcToken"`
	DstToken  string            `json:"dstToken"`
	SrcUser   string            `json:"srcUser"`
	DstUser   string            `json:"dstUser"`
	MessageID string            `json:"messageId"`
	LabelMap  map[string]string `json:"labelMap"`
}

type copyResponse struct {
	OK          bool     `json:"ok"`
	DstID       string   `json:"dstId,omitempty"`
	Bytes       int      `json:"bytes,omitempty"`
	SrcLabelIDs []string `json:"srcLabelIds,omitempty"`
	Status      int      `json:"status,omitempty"`
	Reason      string   `json:"reason,omitempty"`
	Message     string   `json:"message,omitempty"`
	RetryAfter  int      `json:"retryAfter,omitempty"`
}

var apiHostRe = regexp.MustCompile(`^https?://[^/]+(/.*)$`)

// Same idea as rewriteApiUrl in lib/helpers.js: GWS_API_BASE points every Google
// call at a stand-in so the whole app can be tested without a Workspace domain.
func rewriteAPI(u string) string {
	base := strings.TrimRight(os.Getenv("GWS_API_BASE"), "/")
	if base == "" {
		return u
	}
	m := apiHostRe.FindStringSubmatch(u)
	if m == nil {
		return u
	}
	return base + m[1]
}

var copyClient = &http.Client{Timeout: 120 * time.Second}

func googleFail(status int, body []byte, hdr http.Header) copyResponse {
	r := copyResponse{OK: false, Status: status}
	var e struct {
		Error struct {
			Message string `json:"message"`
			Errors  []struct {
				Reason  string `json:"reason"`
				Message string `json:"message"`
			} `json:"errors"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &e) == nil {
		r.Message = e.Error.Message
		if len(e.Error.Errors) > 0 {
			r.Reason = e.Error.Errors[0].Reason
			if r.Message == "" {
				r.Message = e.Error.Errors[0].Message
			}
		}
	}
	if ra := hdr.Get("Retry-After"); ra != "" {
		if n, err := strconv.Atoi(ra); err == nil && n > 0 {
			r.RetryAfter = n
		}
	}
	return r
}

func writeCopy(w http.ResponseWriter, code int, r copyResponse) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(r)
}

func copyHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeCopy(w, http.StatusMethodNotAllowed, copyResponse{Message: "POST only"})
		return
	}
	var req copyRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeCopy(w, http.StatusBadRequest, copyResponse{Message: "bad JSON: " + err.Error()})
		return
	}
	if req.SrcToken == "" || req.DstToken == "" || req.SrcUser == "" || req.DstUser == "" || req.MessageID == "" {
		writeCopy(w, http.StatusBadRequest, copyResponse{Message: "srcToken, dstToken, srcUser, dstUser and messageId are required"})
		return
	}

	// 1. read the original, raw
	getURL := rewriteAPI("https://gmail.googleapis.com/gmail/v1/users/" + url.PathEscape(req.SrcUser) +
		"/messages/" + url.PathEscape(req.MessageID) + "?format=raw")
	gr, _ := http.NewRequest(http.MethodGet, getURL, nil)
	gr.Header.Set("Authorization", "Bearer "+req.SrcToken)
	gresp, err := copyClient.Do(gr)
	if err != nil {
		writeCopy(w, http.StatusBadGateway, copyResponse{Status: 502, Reason: "network", Message: err.Error()})
		return
	}
	gbody, _ := io.ReadAll(gresp.Body)
	gresp.Body.Close()
	if gresp.StatusCode != http.StatusOK {
		f := googleFail(gresp.StatusCode, gbody, gresp.Header)
		writeCopy(w, gresp.StatusCode, f)
		return
	}
	var msg struct {
		Raw      string   `json:"raw"`
		LabelIDs []string `json:"labelIds"`
	}
	if err := json.Unmarshal(gbody, &msg); err != nil || msg.Raw == "" {
		writeCopy(w, http.StatusBadGateway, copyResponse{Status: 502, Reason: "badResponse", Message: "no raw message in the response"})
		return
	}
	// 2. base64url -> bytes (Google omits padding; be tolerant of either)
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(msg.Raw, "="))
	if err != nil {
		writeCopy(w, http.StatusBadGateway, copyResponse{Status: 502, Reason: "badResponse", Message: "raw is not base64url: " + err.Error()})
		return
	}

	// 3. map labels; anything unmapped is dropped (never the archive's own INBOX/SENT)
	mapped := []string{}
	seen := map[string]bool{}
	// "*" is a label applied to every message (the archive's parent label)
	if d, ok := req.LabelMap["*"]; ok && d != "" {
		mapped = append(mapped, d)
		seen[d] = true
	}
	for _, l := range msg.LabelIDs {
		if d, ok := req.LabelMap[l]; ok && d != "" && !seen[d] {
			mapped = append(mapped, d)
			seen[d] = true
		}
	}

	// 4. messages.insert, multipart/related: JSON metadata + message/rfc822 bytes
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	h1 := textproto.MIMEHeader{}
	h1.Set("Content-Type", "application/json; charset=UTF-8")
	p1, _ := mw.CreatePart(h1)
	meta, _ := json.Marshal(map[string][]string{"labelIds": mapped})
	p1.Write(meta)
	h2 := textproto.MIMEHeader{}
	h2.Set("Content-Type", "message/rfc822")
	p2, _ := mw.CreatePart(h2)
	p2.Write(raw)
	mw.Close()

	postURL := rewriteAPI("https://gmail.googleapis.com/upload/gmail/v1/users/" + url.PathEscape(req.DstUser) +
		"/messages?uploadType=multipart&internalDateSource=dateHeader")
	pr, _ := http.NewRequest(http.MethodPost, postURL, &buf)
	pr.Header.Set("Authorization", "Bearer "+req.DstToken)
	pr.Header.Set("Content-Type", fmt.Sprintf("multipart/related; boundary=%s", mw.Boundary()))
	presp, err := copyClient.Do(pr)
	if err != nil {
		writeCopy(w, http.StatusBadGateway, copyResponse{Status: 502, Reason: "network", Message: err.Error()})
		return
	}
	pbody, _ := io.ReadAll(presp.Body)
	presp.Body.Close()
	if presp.StatusCode != http.StatusOK {
		writeCopy(w, presp.StatusCode, googleFail(presp.StatusCode, pbody, presp.Header))
		return
	}
	var ins struct {
		ID string `json:"id"`
	}
	json.Unmarshal(pbody, &ins)
	writeCopy(w, http.StatusOK, copyResponse{OK: true, DstID: ins.ID, Bytes: len(raw), SrcLabelIDs: msg.LabelIDs})
}
