package core

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/metacubex/mihomo/config"
)

// The configuration as Android's org.json writes it: every "/" escaped as "\/".
const escaped = `{"mode":"rule","log-level":"silent","ipv6":false,
"dns":{"enable":true,"enhanced-mode":"fake-ip","fake-ip-range":"198.18.0.1\/16","nameserver":["https:\/\/1.1.1.1\/dns-query"]},
"tun":{"enable":true,"stack":"gvisor","file-descriptor":42,"auto-route":false,"auto-detect-interface":false,"dns-hijack":["any:53"],"mtu":1500},
"proxies":[{"name":"wireguard","type":"wireguard","server":"1.2.3.4","port":51820,"ip":"10.8.0.2","private-key":"yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=","public-key":"HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=","allowed-ips":["0.0.0.0\/0"],"udp":true,"mtu":1280,"remote-dns-resolve":true,"dns":["1.1.1.1"]},
 {"name":"reality","type":"vless","server":"1.2.3.4","port":443,"uuid":"9d8a8e0e-0000-4000-8000-000000000000","network":"tcp","tls":true,"udp":true,"flow":"xtls-rprx-vision","servername":"www.microsoft.com","client-fingerprint":"chrome","reality-opts":{"public-key":"HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw","short-id":"abcd"}}],
"proxy-groups":[{"name":"TrackNothing","type":"fallback","proxies":["wireguard","reality"],"url":"https:\/\/www.gstatic.com\/generate_204","interval":300,"lazy":false}],
"rules":["IP-CIDR,10.0.0.0\/8,DIRECT,no-resolve","MATCH,TrackNothing"]}`

func TestEscapedSlashesParse(t *testing.T) {
	if _, err := config.Parse([]byte(escaped)); err == nil {
		t.Fatal("expected the raw escaped configuration to be rejected; the test no longer covers the bug")
	}
	cfg, err := config.Parse(normalize([]byte(escaped)))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.General.Tun.FileDescriptor != 42 {
		t.Fatalf("tun file descriptor = %d", cfg.General.Tun.FileDescriptor)
	}
	if _, ok := cfg.Proxies["reality"]; !ok {
		t.Fatal("reality proxy missing")
	}
}

func TestYAMLUnchanged(t *testing.T) {
	if got := string(normalize([]byte(idle))); got != idle {
		t.Fatalf("normalize changed YAML: %q", got)
	}
}

func TestBuildParsesOnEveryPlatform(t *testing.T) {
	proxies := []map[string]any{
		{"name": "wireguard", "type": "wireguard", "server": "1.2.3.4", "port": 51820, "ip": "10.8.0.2",
			"private-key": "yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=", "public-key": "HIgo9xNzJMWLKASShiTqIybxZ0U3wGLiUeJ1PKf8ykw=",
			"allowed-ips": []string{"0.0.0.0/0"}, "udp": true, "mtu": 1280, "remote-dns-resolve": true, "dns": []string{"1.1.1.1"}},
	}
	for _, platform := range []string{"android", "apple", "windows"} {
		for _, smart := range []bool{false, true} {
			text, err := Build(Options{Platform: platform, FD: 42, Smart: smart, Proxies: proxies, Order: []string{"wireguard"}})
			if err != nil {
				t.Fatal(platform, err)
			}
			cfg, err := config.Parse(normalize([]byte(text)))
			if err != nil {
				t.Fatal(platform, smart, err)
			}
			if platform == "windows" {
				if cfg.General.Tun.FileDescriptor != 0 || !cfg.General.Tun.AutoRoute || cfg.Rules[0].Payload() != "Veilbird.exe" {
					t.Fatalf("windows tun or process rule wrong: %+v", cfg.General.Tun)
				}
			} else if cfg.General.Tun.FileDescriptor != 42 || cfg.General.Tun.AutoRoute {
				t.Fatalf("%s tun = %+v", platform, cfg.General.Tun)
			}
			// IPv6 connections from apps in the tun are carried (direct ones leave over the device's IPv6); names stay IPv4.
			if !cfg.General.IPv6 || cfg.DNS.IPv6 {
				t.Fatalf("%s ipv6 = %v, dns ipv6 = %v", platform, cfg.General.IPv6, cfg.DNS.IPv6)
			}
			// The AI set in both modes (it keeps AI on the tunnel and tells the apps AI is in use), plus 3 when smart.
			if got, want := len(cfg.RuleProviders), map[bool]int{false: 1, true: 4}[smart]; got != want {
				t.Fatalf("%s smart=%v rule providers = %d, want %d", platform, smart, got, want)
			}
			if _, ok := cfg.RuleProviders["ai"]; !ok {
				t.Fatalf("%s smart=%v: no AI rule set", platform, smart)
			}
			if last := cfg.Rules[len(cfg.Rules)-1]; last.Adapter() != group {
				t.Fatalf("last rule goes to %s", last.Adapter())
			}
		}
	}
	if _, err := Build(Options{Platform: "linux", Proxies: proxies, Order: []string{"wireguard"}}); err == nil {
		t.Fatal("unknown platform accepted")
	}
}

// The Windows adapter takes IPv6 only where the computer has it to the internet, whatever mihomo's own check says.
func TestWindowsTakesIPv6OnlyWithInternetIPv6(t *testing.T) {
	t.Setenv("SKIP_SYSTEM_IPV6_CHECK", "1") // mihomo's own check would look at this machine
	defer func(real func() ([]net.Addr, error)) { interfaceAddresses = real }(interfaceAddresses)
	proxies := []map[string]any{{"name": "a", "type": "ss", "server": "1.2.3.4", "port": 1, "cipher": "aes-128-gcm", "password": "x"}}
	for name, c := range map[string]struct {
		addresses []string
		err       error
		want      int
	}{
		"IPv4 only":                {[]string{"127.0.0.1/8", "::1/128", "192.168.1.5/24", "fe80::1/64"}, nil, 0},
		"local IPv6 from a router": {[]string{"192.168.1.5/24", "fd12:3456:789a::5/64"}, nil, 0},
		"our own adapter":          {[]string{"192.168.1.5/24", "198.18.0.1/30", "fdfe:dcba:9876::1/126"}, nil, 0},
		"IPv6 to the internet":     {[]string{"192.168.1.5/24", "fe80::1/64", "2408:8000::5/64"}, nil, 1},
		"addresses not readable":   {nil, errors.New("no access"), 1},
	} {
		interfaceAddresses = func() ([]net.Addr, error) {
			out := []net.Addr{}
			for _, text := range c.addresses {
				ip, network, err := net.ParseCIDR(text)
				if err != nil {
					t.Fatal(err)
				}
				out = append(out, &net.IPNet{IP: ip, Mask: network.Mask})
			}
			return out, c.err
		}
		text, err := Build(Options{Platform: "windows", Proxies: proxies, Order: []string{"a"}})
		if err != nil {
			t.Fatal(name, err)
		}
		cfg, err := config.Parse(normalize([]byte(text)))
		if err != nil {
			t.Fatal(name, err)
		}
		if got := len(cfg.General.Tun.Inet6Address); got != c.want {
			t.Errorf("%s: %d IPv6 addresses on the adapter, want %d", name, got, c.want)
		}
	}
}

func TestReachWithoutCoreAnswersMinusOne(t *testing.T) {
	if got := Reach("not an address", 100); got != -1 {
		t.Fatalf("Reach(bad) = %d, want -1", got)
	}
}

func TestSiteGroupsByRegistrablePart(t *testing.T) {
	cases := map[string]string{
		"objects.githubusercontent.com": "githubusercontent.com",
		"mirrors.tuna.tsinghua.edu.cn":  "tsinghua.edu.cn",
		"www.bbc.co.uk":                 "bbc.co.uk",
		"github.com":                    "github.com",
		"1.2.3.4":                       "1.2.3.4",
		"localhost":                     "localhost",
	}
	for in, want := range cases {
		if got := site(in); got != want {
			t.Errorf("site(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestActivityWithoutCoreIsEmpty(t *testing.T) {
	var out struct {
		Conns []any      `json:"conns"`
		Hours [][2]int64 `json:"hours"`
		DNS   []any      `json:"dns"`
	}
	if err := json.Unmarshal([]byte(Activity()), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Conns) != 0 || len(out.Hours) != 24 || out.DNS == nil {
		t.Fatalf("unexpected %+v", out)
	}
}

func TestTopRanksByBytes(t *testing.T) {
	rows := top(map[string]*amount{"a": {Proxy: 5}, "b": {Direct: 9}, "c": {Proxy: 1, Direct: 1}}, 2)
	if len(rows) != 2 || rows[0].Name != "b" || rows[0].Proxy || rows[1].Name != "a" || !rows[1].Proxy {
		t.Fatalf("unexpected %+v", rows)
	}
}

// hangingListener accepts connections and never answers: a transport blocked after the handshake.
func hangingListener(t *testing.T) int {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			t.Cleanup(func() { _ = conn.Close() })
		}
	}()
	return listener.Addr().(*net.TCPAddr).Port
}

// Connecting does not wait for a transport that hangs: the first answer in ladder order counts, and when only a
// later transport answered, the group is pinned to it so traffic does not go to the untested earlier one.
func TestProbeFirst(t *testing.T) {
	page := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer page.Close()
	proxy := connectProxy()
	defer proxy.Close()
	up, slow := proxy.Listener.Addr().(*net.TCPAddr).Port, hangingListener(t)
	for _, order := range [][]string{{"up", "slow"}, {"slow", "up"}} {
		configuration := fmt.Sprintf("mode: rule\nlog-level: silent\nproxies:\n  - {name: up, type: http, server: 127.0.0.1, port: %d}\n  - {name: slow, type: http, server: 127.0.0.1, port: %d}\nproxy-groups:\n  - {name: Line, type: fallback, proxies: [%s], url: '%s/204', interval: 300, lazy: true}\nrules:\n  - MATCH,Line\n", up, slow, strings.Join(order, ", "), page.URL)
		if err := start(t.TempDir(), configuration); err != nil {
			t.Fatal(err)
		}
		started := time.Now()
		got := ProbeFirst(strings.Join(order, ","), "Line", page.URL+"/204", 4000)
		elapsed := time.Since(started)
		if !strings.HasPrefix(got, "up=") || strings.Contains(got, "slow") {
			t.Fatalf("%v: got %q", order, got)
		}
		limit := 500 * time.Millisecond
		if order[0] == "slow" {
			limit = settle + 500*time.Millisecond
		}
		if elapsed > limit {
			t.Fatalf("%v: took %v", order, elapsed)
		}
		if now := Now("Line"); now != "up" {
			t.Fatalf("%v: group uses %q", order, now)
		}
		Stop()
	}
}

// A smart connection starts without downloading the rule sets: missing ones get a stale placeholder that mihomo
// loads at once and refreshes in the background.
func TestRuleSetsDoNotBlockStart(t *testing.T) {
	home := t.TempDir()
	slow := hangingListener(t)
	providers := []string{}
	for _, set := range smartRuleSets {
		providers = append(providers, fmt.Sprintf("  %s: {type: http, behavior: %s, format: mrs, url: 'http://127.0.0.1:%d/%s.mrs', path: '%s', interval: 86400}", set.provider, set.behavior, slow, set.name, ruleSetPath(set.kind, set.name)))
	}
	configuration := "mode: rule\nlog-level: silent\nrule-providers:\n" + strings.Join(providers, "\n") + "\nrules:\n  - RULE-SET,cn_domain,DIRECT\n  - RULE-SET,cn_ip,DIRECT\n  - MATCH,DIRECT\n"
	seedRuleSets(home, true)
	started := time.Now()
	if err := start(home, configuration); err != nil {
		t.Fatal(err)
	}
	defer Stop()
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("start waited %v for the rule sets", elapsed)
	}
	for _, set := range smartRuleSets {
		info, err := os.Stat(filepath.Join(home, "rules", set.kind+"-"+set.name+".mrs"))
		if err != nil || info.ModTime().After(time.Unix(1, 0)) {
			t.Fatalf("%s: %v %v", set.name, err, info)
		}
	}
	// A second seeding leaves existing files alone.
	seedRuleSets(home, true)
}

func TestBuildPerAppRouting(t *testing.T) {
	proxies := []map[string]any{{"name": "reality", "type": "vless", "server": "1.2.3.4", "port": 443, "uuid": "c7a5b0f4-1d2e-4c3b-9a8f-0e1d2c3b4a59"}}
	parse := func(o Options) *config.Config {
		o.Platform, o.Proxies, o.Order = "windows", proxies, []string{"reality"}
		text, err := Build(o)
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := config.Parse(normalize([]byte(text)))
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	only := parse(Options{AppMode: "only", Apps: []string{"chrome.exe", "Telegram.exe", "bad,name.exe", "chrome.exe"}})
	var tunneled []string
	for _, rule := range only.Rules {
		if rule.RuleType().String() == "ProcessName" && rule.Adapter() == group {
			tunneled = append(tunneled, rule.Payload())
		}
	}
	if strings.Join(tunneled, " ") != "chrome.exe Telegram.exe" || only.Rules[len(only.Rules)-1].Adapter() != "DIRECT" {
		t.Fatalf("only: tunneled %v, last %s", tunneled, only.Rules[len(only.Rules)-1].Adapter())
	}
	except := parse(Options{AppMode: "except", Apps: []string{"steam.exe"}, Smart: true})
	if except.Rules[1].Payload() != "steam.exe" || except.Rules[1].Adapter() != "DIRECT" || except.Rules[len(except.Rules)-1].Adapter() != group {
		t.Fatalf("except: rule 1 %s→%s", except.Rules[1].Payload(), except.Rules[1].Adapter())
	}
	// Android leaves apps out of its tun itself; the core ignores the list there.
	text, _ := Build(Options{Platform: "android", Proxies: proxies, Order: []string{"reality"}, AppMode: "only", Apps: []string{"x"}})
	if strings.Contains(text, "PROCESS-NAME") {
		t.Fatal("android config has process rules")
	}
}

func TestAppUsageKeepsDaysAcrossConnections(t *testing.T) {
	home := t.TempDir()
	today := time.Now().Format("2006-01-02")
	old := time.Now().AddDate(0, 0, -40).Format("2006-01-02")
	appUsage.begin(home)
	appUsage.count(today, "chrome.exe", 900, true)
	appUsage.count(today, "steam.exe", 300, false)
	appUsage.count(old, "chrome.exe", 5000, true)
	appUsage.count(today, "", 100, true)
	appUsage.flush()
	// A second connection adds to the same day.
	appUsage.begin(home)
	appUsage.count(today, "chrome.exe", 100, false)
	var rows []rankRow
	if err := json.Unmarshal([]byte(AppUsage(home, 7)), &rows); err != nil {
		t.Fatal(err)
	}
	want := []rankRow{{Name: "chrome.exe", Bytes: 1000, Proxy: true}, {Name: "steam.exe", Bytes: 300, Proxy: false}}
	if !reflect.DeepEqual(rows, want) {
		t.Fatalf("got %+v, want %+v", rows, want)
	}
	saved := readAppDays(home)
	if _, ok := saved[old]; ok {
		t.Fatal("days older than 30 are dropped")
	}
	if AppUsage(t.TempDir(), 7) != "[]" {
		t.Fatal("no file: empty list")
	}
	appUsage.begin("")
}

func TestCustomRules(t *testing.T) {
	lines := []string{
		"# mine", "example.com, direct", "+.ads.example,block", "10.8.1.0/16, proxy", "2001:db8::1/32,direct",
		"DOMAIN-KEYWORD,video,Proxy", "domain,Exact.Example,REJECT # comment", "nonsense", "bad/cidr,direct", "", "a b,direct",
	}
	got := customRules(lines, "TrackNothing")
	want := []string{
		"DOMAIN-SUFFIX,example.com,DIRECT", "DOMAIN-SUFFIX,ads.example,REJECT", "IP-CIDR,10.8.0.0/16,TrackNothing,no-resolve",
		"IP-CIDR6,2001:db8::/32,DIRECT,no-resolve", "DOMAIN-KEYWORD,video,TrackNothing", "DOMAIN,exact.example,REJECT",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("rules\n got %q\nwant %q", got, want)
	}
	out, err := Build(Options{Platform: "android", Proxies: []map[string]any{{"name": "reality", "type": "vless"}}, Order: []string{"reality"}, Smart: true, Rules: lines})
	if err != nil {
		t.Fatal(err)
	}
	custom, smart := strings.Index(out, "DOMAIN-SUFFIX,example.com,DIRECT"), strings.Index(out, "RULE-SET,")
	if custom < 0 || smart < 0 || custom > smart {
		t.Fatalf("custom rules must come before smart routing: %s", out)
	}
}
