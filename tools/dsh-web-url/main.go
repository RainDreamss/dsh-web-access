// Command dsh-web-url is the cross-platform launcher for DSH Go's managed
// start mode.
//
// DSH Go runs one command over SSH and reads a `dsh web: <url>` banner from its
// stdout; the process must stay alive for as long as the tunnel is needed. The
// shell version (tools/dsh-web-attach.sh) can only do this on Linux because it
// needs /bin/sh, systemd and /proc. This binary carries no runtime dependency
// at all, so the same file works on Linux, Windows and macOS.
//
// The token is published by the dsh-web-access plugin into a state file
// ($DSH_HOME/dsh-web-access/token.env). Where that file lives depends on the
// deployment:
//
//	Linux/macOS, dsh on this machine     $DSH_HOME or ~/.dsh
//	Windows, dsh on this machine         %DSH_HOME% or %USERPROFILE%\.dsh
//	WSL, dsh on the Windows host         /mnt/c/Users/<who>/.dsh
//
// The last case is why this binary searches: a WSL shell has no $USERPROFILE,
// so the Windows profile is discovered under the mounted drives. Candidates are
// ranked by the liveness probe first (the token a live listener accepts is the
// right token) and by mtime second (freshest wins), which is deterministic and
// self-explaining under --check --verbose.
//
// Liveness is a probe, not a PID check: the PID in the state file belongs to the
// process that wrote it, which is meaningless across an OS boundary (WSL reads
// a Windows PID, and vice versa):
//
//	GET <origin>/?token=<token>
//	  2xx/3xx -> this token belongs to the live instance
//	  401/403 -> stale file; another instance is (or will be) published
//	  refused -> the listener is not up
//
// Usage (DSH Go -> host -> 启动命令), always the absolute path of this binary:
//
//	Linux:   /home/<user>/bin/dsh-web-url
//	Windows: C:\Users\<user>\bin\dsh-web-url.exe
//
// Options: --once --json --check --state PATH --interval SEC --timeout SEC
// --unit NAME --no-probe --verbose --version --help
//
// Exit codes: 0 ok / instance rotated / parent gone; 1 usage or unreadable
// state; 2 no state file within the timeout; 3 listener unreachable or token
// rejected for the whole timeout. stdout carries only the banner; diagnostics
// always go to stderr.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	bannerPrefix = "dsh web: "
	startupPoll  = 500 * time.Millisecond
	probeTimeout = 3 * time.Second
)

// Set at build time with -ldflags "-X main.version=... -X main.commit=...".
var (
	version = "dev"
	commit  = "unknown"
)

var bannerRE = regexp.MustCompile(`^dsh web: https?://\S+$`)

// ---------------------------------------------------------------------------
// options

type options struct {
	once     bool
	json     bool
	check    bool
	verbose  bool
	help     bool
	version  bool
	probe    bool
	state    string
	unit     string
	interval time.Duration
	timeout  time.Duration
	ignored  []string
}

func usage() string {
	return strings.Join([]string{
		"Usage: dsh-web-url [options]",
		"",
		"Prints the `dsh web: <url>` banner for the CURRENT dsh web instance and",
		"stays alive while DSH Go holds the SSH tunnel.",
		"",
		"  --once            print the banner once and exit (no watchdog)",
		"  --json            print the snapshot as JSON instead of the banner",
		"  --check           run assertions and report pass/fail (exit 1 on failure)",
		"  --state PATH      state file (default: discovered, see below)",
		"  --interval SEC    watchdog poll interval (default 5)",
		"  --timeout SEC     how long to wait for a usable state file (default 60)",
		"  --unit NAME       systemd user unit (default dsh-web.service, Linux only)",
		"  --no-probe        skip the HTTP liveness probe",
		"  --verbose         log decisions to stderr",
		"  --version         print the build version",
		"  --help            show this text",
		"",
		"Without --state the state file is discovered: $DSH_HOME, then ~/.dsh, then",
		"(on Linux) <mount>/Users/*/.dsh under mounted Windows drives. Candidates are",
		"ranked by HTTP probe first and mtime second; DSH_WEB_SEARCH_ROOTS overrides",
		"the mounted-drive roots (path list) for testing.",
		"",
		"DSH Go appends `--host/--port/--no-open` to the launch command; they are",
		"accepted and ignored here (the state file is the source of truth).",
	}, "\n")
}

func parseArgs(argv []string) (*options, error) {
	opts := &options{
		probe:    true,
		state:    os.Getenv("DSH_WEB_STATE"),
		unit:     "dsh-web.service",
		interval: 5 * time.Second,
		timeout:  60 * time.Second,
	}
	if v := os.Getenv("DSH_WEB_UNIT"); v != "" {
		opts.unit = v
	}
	if v := os.Getenv("DSH_WEB_ATTACH_INTERVAL"); v != "" {
		opts.interval = seconds(v, opts.interval)
	}
	if v := os.Getenv("DSH_WEB_ATTACH_TIMEOUT"); v != "" {
		opts.timeout = seconds(v, opts.timeout)
	}
	if v := os.Getenv("DSH_WEB_NO_PROBE"); v != "" {
		opts.probe = false
	}

	take := func(i int, flag string) (string, int, error) {
		if i+1 >= len(argv) {
			return "", i, fmt.Errorf("%s needs a value", flag)
		}
		return argv[i+1], i + 1, nil
	}

	for i := 0; i < len(argv); i++ {
		arg := argv[i]
		// DSH Go appends its own `dsh web` flags to the launch command, e.g.
		// `--host 127.0.0.1 --port 0 --no-open`. They target dsh itself, not this
		// launcher (which reads host/port/token from the state file), so accept
		// and ignore them.
		if strings.HasPrefix(arg, "--host=") || strings.HasPrefix(arg, "--port=") {
			opts.ignored = append(opts.ignored, arg)
			continue
		}
		switch arg {
		case "--once":
			opts.once = true
		case "--json":
			opts.json = true
		case "--check":
			opts.check = true
		case "--verbose":
			opts.verbose = true
		case "--no-probe":
			opts.probe = false
		case "--help", "-h":
			opts.help = true
		case "--version", "-v":
			opts.version = true
		case "--state":
			v, next, err := take(i, arg)
			if err != nil {
				return nil, err
			}
			opts.state, i = v, next
		case "--unit":
			v, next, err := take(i, arg)
			if err != nil {
				return nil, err
			}
			opts.unit, i = v, next
		case "--interval":
			v, next, err := take(i, arg)
			if err != nil {
				return nil, err
			}
			d, err := parseSeconds(v)
			if err != nil {
				return nil, errors.New("--interval must be a positive number")
			}
			opts.interval, i = d, next
		case "--timeout":
			v, next, err := take(i, arg)
			if err != nil {
				return nil, err
			}
			d, err := parseSeconds(v)
			if err != nil {
				return nil, errors.New("--timeout must be a positive number")
			}
			opts.timeout, i = d, next
		case "--host", "--port":
			v, next, err := take(i, arg)
			if err != nil {
				return nil, err
			}
			opts.ignored = append(opts.ignored, arg+" "+v)
			i = next
		case "--open", "--no-open":
			opts.ignored = append(opts.ignored, arg)
		default:
			return nil, fmt.Errorf("unknown option: %s", arg)
		}
	}
	if opts.interval <= 0 {
		return nil, errors.New("--interval must be a positive number")
	}
	if opts.timeout <= 0 {
		return nil, errors.New("--timeout must be a positive number")
	}
	return opts, nil
}

// parseSeconds accepts fractional seconds; anything non-positive is an error.
func parseSeconds(raw string) (time.Duration, error) {
	f, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || f <= 0 {
		return 0, errors.New("not a positive number")
	}
	return time.Duration(f * float64(time.Second)), nil
}

// seconds is the lenient form used for environment variables.
func seconds(raw string, fallback time.Duration) time.Duration {
	if d, err := parseSeconds(raw); err == nil {
		return d
	}
	return fallback
}

// ---------------------------------------------------------------------------
// logging

func logf(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "dsh-web-url: "+format+"\n", args...)
}

func verbosef(opts *options, format string, args ...any) {
	if opts.verbose {
		logf(format, args...)
	}
}

// ---------------------------------------------------------------------------
// state file

type snapshot struct {
	File    string
	URL     string
	Token   string
	Port    string
	PID     *int64
	Updated string
}

// unquote turns `'a'\''b'` back into `a'b` (index.js writes single-quoted values).
func unquote(raw string) string {
	v := strings.TrimSpace(raw)
	if len(v) >= 2 && strings.HasPrefix(v, "'") && strings.HasSuffix(v, "'") {
		inner := v[1 : len(v)-1]
		inner = strings.ReplaceAll(inner, `'\''`, "'")
		return inner
	}
	return v
}

// readState parses the state file; a missing file is (nil, nil).
func readState(path string) (*snapshot, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("cannot read %s: %v", path, err)
	}
	env := map[string]string{}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSuffix(line, "\r")
		eq := strings.IndexByte(line, '=')
		if eq <= 0 {
			continue
		}
		key := line[:eq]
		if !isKey(key) {
			continue
		}
		env[key] = unquote(line[eq+1:])
	}
	snap := &snapshot{File: path, URL: env["DSH_WEB_URL"], Token: env["DSH_WEB_TOKEN"],
		Port: env["DSH_WEB_PORT"], Updated: env["DSH_WEB_UPDATED"]}
	if snap.Token == "" && snap.URL != "" {
		snap.Token = tokenFromURL(snap.URL)
	}
	if raw, ok := env["DSH_WEB_PID"]; ok {
		if pid, err := strconv.ParseInt(raw, 10, 64); err == nil {
			snap.PID = &pid
		}
	}
	return snap, nil
}

func isKey(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' {
			continue
		}
		return false
	}
	return true
}

func tokenFromURL(raw string) string {
	idx := strings.Index(raw, "token=")
	if idx < 0 {
		return ""
	}
	rest := raw[idx+len("token="):]
	if end := strings.IndexAny(rest, "&#"); end >= 0 {
		rest = rest[:end]
	}
	return rest
}

// ---------------------------------------------------------------------------
// discovery

type candidate struct {
	path   string
	source string
	mtime  time.Time
}

// stateCandidates lists the files worth reading, newest first.
// An explicit --state (or DSH_WEB_STATE) short-circuits discovery.
func stateCandidates(opts *options) []candidate {
	if opts.state != "" {
		return []candidate{{path: opts.state, source: "explicit"}}
	}
	var list []candidate
	add := func(path, source string) {
		info, err := os.Stat(path)
		if err != nil {
			return
		}
		for _, c := range list {
			if c.path == path {
				return
			}
		}
		list = append(list, candidate{path: path, source: source, mtime: info.ModTime()})
	}

	if home := os.Getenv("DSH_HOME"); home != "" {
		add(filepath.Join(home, "dsh-web-access", "token.env"), "DSH_HOME")
	}
	if home, err := os.UserHomeDir(); err == nil {
		add(filepath.Join(home, ".dsh", "dsh-web-access", "token.env"), "home")
	}
	for _, root := range windowsMountRoots() {
		matches, err := filepath.Glob(filepath.Join(root, "Users", "*", ".dsh", "dsh-web-access", "token.env"))
		if err != nil {
			continue
		}
		for _, m := range matches {
			add(m, "windows-mount")
		}
	}

	// Newest first: when the probe cannot decide, the freshest file wins.
	for i := 1; i < len(list); i++ {
		for j := i; j > 0 && list[j].mtime.After(list[j-1].mtime); j-- {
			list[j], list[j-1] = list[j-1], list[j]
		}
	}
	return list
}

// windowsMountRoots finds mounted Windows drives (WSL) or returns the override.
func windowsMountRoots() []string {
	if override := os.Getenv("DSH_WEB_SEARCH_ROOTS"); override != "" {
		var roots []string
		for _, p := range filepath.SplitList(override) {
			if p != "" {
				roots = append(roots, p)
			}
		}
		return roots
	}
	if runtime.GOOS != "linux" {
		return nil
	}
	entries, err := os.ReadDir("/mnt")
	if err != nil {
		return nil
	}
	var roots []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		root := filepath.Join("/mnt", entry.Name())
		if info, err := os.Stat(filepath.Join(root, "Users")); err == nil && info.IsDir() {
			roots = append(roots, root)
		}
	}
	return roots
}

// ---------------------------------------------------------------------------
// liveness probe

type probeResult struct {
	ok     bool
	kind   string // ok | stale | network | status | invalid
	status int
	code   string
}

var httpClient = &http.Client{
	Timeout: probeTimeout,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
	Transport: &http.Transport{DisableKeepAlives: true},
}

func probe(rawurl string) probeResult {
	if !strings.HasPrefix(rawurl, "http://") && !strings.HasPrefix(rawurl, "https://") {
		return probeResult{kind: "invalid"}
	}
	req, err := http.NewRequest(http.MethodGet, rawurl, nil)
	if err != nil {
		return probeResult{kind: "invalid"}
	}
	req.Header.Set("Connection", "close")
	resp, err := httpClient.Do(req)
	if err != nil {
		kind := "network"
		if strings.Contains(err.Error(), "timeout") {
			kind = "network"
		}
		return probeResult{kind: kind, code: err.Error()}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 400:
		return probeResult{ok: true, kind: "ok", status: resp.StatusCode}
	case resp.StatusCode == 401 || resp.StatusCode == 403:
		return probeResult{kind: "stale", status: resp.StatusCode}
	default:
		return probeResult{kind: "status", status: resp.StatusCode}
	}
}

func (r probeResult) detail() string {
	if r.code != "" {
		return r.code
	}
	if r.status != 0 {
		return "HTTP " + strconv.Itoa(r.status)
	}
	return r.kind
}

// ---------------------------------------------------------------------------
// systemd (Linux only; silently skipped elsewhere)

func systemdEnv() []string {
	env := os.Environ()
	if os.Getenv("XDG_RUNTIME_DIR") == "" {
		env = append(env, "XDG_RUNTIME_DIR=/run/user/"+strconv.Itoa(os.Getuid()))
	}
	return env
}

func systemctlMainPID(unit string) (int64, bool) {
	if runtime.GOOS != "linux" {
		return 0, false
	}
	cmd := exec.Command("systemctl", "--user", "show", "-p", "MainPID", "--value", unit)
	cmd.Env = systemdEnv()
	out, err := cmd.Output()
	if err != nil {
		return 0, false
	}
	pid, err := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
	if err != nil || pid <= 0 {
		return 0, false
	}
	return pid, true
}

func ensureUnit(unit string, opts *options) {
	if runtime.GOOS != "linux" {
		return
	}
	cmd := exec.Command("systemctl", "--user", "start", unit)
	cmd.Env = systemdEnv()
	err := cmd.Run()
	verbosef(opts, "systemctl --user start %s -> %v", unit, err)
}

// ---------------------------------------------------------------------------
// resolve

// resolve waits until a candidate names a usable, live instance.
func resolve(opts *options) (*snapshot, bool, int) {
	deadline := time.Now().Add(opts.timeout)
	triedUnit := false
	sawState := false
	last := "timed out"
	for {
		for _, cand := range stateCandidates(opts) {
			snap, err := readState(cand.path)
			if err != nil || snap == nil {
				if err != nil {
					last = err.Error()
				}
				continue
			}
			sawState = true
			verbosef(opts, "candidate %s (%s) url=%s", snap.File, cand.source, redact(snap.URL))
			if snap.URL == "" || snap.Token == "" {
				last = "state file lacks DSH_WEB_URL / DSH_WEB_TOKEN"
				continue
			}
			if !opts.probe {
				return snap, false, 0
			}
			res := probe(snap.URL)
			if res.ok {
				return snap, true, 0
			}
			last = res.detail()
			if res.kind == "stale" {
				last = "stale token"
				verbosef(opts, "%s holds a token the listener rejects (%s); waiting", snap.File, res.detail())
			} else {
				verbosef(opts, "%s not reachable yet (%s); waiting", snap.File, res.detail())
			}
		}
		if time.Now().After(deadline) {
			break
		}
		if !sawState && !triedUnit {
			triedUnit = true
			ensureUnit(opts.unit, opts)
		}
		time.Sleep(startupPoll)
	}
	code := 3
	if !sawState {
		code = 2
	}
	logf("no usable instance within %s (%s)", opts.timeout, last)
	return nil, false, code
}

// ---------------------------------------------------------------------------
// watchdog

func watch(opts *options, snap *snapshot) int {
	parent := newParentWatcher()
	failures := 0
	for {
		time.Sleep(opts.interval)
		if parent.Changed() {
			verbosef(opts, "parent changed (SSH session ended)")
			return 0
		}
		cur, err := readState(snap.File)
		if err != nil {
			logf("%v", err)
			cur = nil
		}
		if cur != nil && cur.URL != "" && cur.URL != snap.URL {
			verbosef(opts, "instance rotated (state file URL changed)")
			return 0
		}
		if !opts.probe {
			continue
		}
		res := probe(snap.URL)
		switch res.kind {
		case "stale":
			verbosef(opts, "token rejected; instance rotated or stopped")
			return 0
		case "network", "status":
			failures++
			if time.Duration(failures)*opts.interval >= opts.timeout {
				logf("listener unreachable for %s (%s)", opts.timeout, res.detail())
				return 3
			}
		default:
			failures = 0
		}
	}
}

// ---------------------------------------------------------------------------
// --check

var tokenParamRE = regexp.MustCompile(`([?&]token=)[^&\s]+`)

// redact hides the token in human-facing output; the state file stays as-is.
func redact(text string) string {
	return tokenParamRE.ReplaceAllString(text, "${1}***")
}

func banner(snap *snapshot) string {
	return bannerPrefix + snap.URL
}

func runCheck(opts *options) int {
	failed := false
	pass := func(name string, ok bool, detail string) {
		label := "ok  "
		if !ok {
			label = "FAIL"
			failed = true
		}
		if detail == "" {
			fmt.Printf("%s %s\n", label, name)
		} else {
			fmt.Printf("%s %s — %s\n", label, name, detail)
		}
	}

	candidates := stateCandidates(opts)
	verbosef(opts, "candidates: %d", len(candidates))
	var snap *snapshot
	for _, cand := range candidates {
		verbosef(opts, "candidate %s (%s)", cand.path, cand.source)
		s, err := readState(cand.path)
		if err != nil {
			pass("state file exists", false, err.Error())
			return 1
		}
		if s == nil {
			continue
		}
		if snap == nil {
			snap = s
		}
		if opts.probe && s.URL != "" && probe(s.URL).ok {
			snap = s
			break
		}
	}
	if snap == nil {
		detail := "no candidate found"
		if opts.state != "" {
			detail = opts.state
		}
		pass("state file exists", false, detail)
		return 1
	}
	pass("state file exists", true, "")

	hasHTTP := strings.HasPrefix(snap.URL, "http://") || strings.HasPrefix(snap.URL, "https://")
	urlDetail := redact(snap.URL)
	if snap.URL == "" {
		urlDetail = "empty"
	}
	pass("DSH_WEB_URL is http(s)", hasHTTP, urlDetail)
	pass("DSH_WEB_TOKEN is non-empty", snap.Token != "", "")
	if snap.PID != nil {
		pass("DSH_WEB_PID is numeric", *snap.PID > 0, strconv.FormatInt(*snap.PID, 10))
	} else {
		pass("DSH_WEB_PID is numeric", false, "null")
	}
	pass("banner format matches dsh web", bannerRE.MatchString(banner(snap)), redact(banner(snap)))

	if pid, ok := systemctlMainPID(opts.unit); ok {
		mine := int64(-1)
		if snap.PID != nil {
			mine = *snap.PID
		}
		pass("state PID is the systemd MainPID", pid == mine,
			fmt.Sprintf("file=%d main=%d", mine, pid))
	}

	if opts.probe {
		res := probe(snap.URL)
		pass("token accepted by the live listener", res.ok, res.detail())
	} else {
		logf("probe disabled by --no-probe")
	}
	if failed {
		return 1
	}
	return 0
}

// ---------------------------------------------------------------------------
// main

type jsonSnapshot struct {
	Status   string  `json:"status"`
	URL      string  `json:"url"`
	Token    string  `json:"token"`
	Port     string  `json:"port"`
	PID      *int64  `json:"pid"`
	Updated  string  `json:"updated"`
	File     string  `json:"file"`
	Verified bool    `json:"verified"`
}

func main() {
	os.Exit(run())
}

func run() int {
	opts, err := parseArgs(os.Args[1:])
	if err != nil {
		logf("%v", err)
		fmt.Fprintln(os.Stderr, usage())
		return 1
	}
	if opts.help {
		fmt.Println(usage())
		return 0
	}
	if opts.version {
		fmt.Printf("dsh-web-url %s (%s) %s/%s\n", version, commit, runtime.GOOS, runtime.GOARCH)
		return 0
	}
	verbosef(opts, "probe=%v interval=%s timeout=%s", opts.probe, opts.interval, opts.timeout)
	if len(opts.ignored) > 0 {
		verbosef(opts, "ignored dsh web flags: %s", strings.Join(opts.ignored, " "))
	}

	if opts.check {
		return runCheck(opts)
	}

	snap, verified, code := resolve(opts)
	if snap == nil {
		return code
	}

	if opts.json {
		body, err := json.Marshal(jsonSnapshot{
			Status: "ok", URL: snap.URL, Token: snap.Token, Port: snap.Port,
			PID: snap.PID, Updated: snap.Updated, File: snap.File, Verified: verified,
		})
		if err != nil {
			logf("cannot encode json: %v", err)
			return 1
		}
		fmt.Println(string(body))
	} else {
		fmt.Println(banner(snap))
	}
	if opts.once {
		return 0
	}

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, os.Interrupt)
	go func() {
		<-signals
		os.Exit(0)
	}()
	return watch(opts, snap)
}
