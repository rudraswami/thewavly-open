package wavly

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// The same rules as compareUpiRequest in the JavaScript SDK, the Guard, the Python SDK and the server; a test keeps
// them equal. JavaScript's \s is wider than Go's, so the whitespace it stops at is spelled out.
var upiLink = regexp.MustCompile(`(?i)upi://pay\?[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}"'<>\\]+`)
var upiAmount = regexp.MustCompile(`^[0-9]{1,9}(\.[0-9]{1,2})?$`)

// CompareUpiRequest compares a UPI payment request (a upi://pay link, the text of its QR code, or an Object with
// "link", or with "payee", "amount_paise" and "currency") with the purchase a check allowed, before anyone pays it.
// A UPI PIN confirms a payment; it does not check it: in Swiggy MCP issue #121 a ₹363.29 cart produced a ₹892 QR that
// was approved and paid. Works offline. Returns {ok, decision: "match" | "mismatch" | "unknown", amount_paise, payee,
// reasons}; amount_paise and payee are nil when the request does not state them. The same rule as every other SDK,
// held to it by a differential test: ASCII case only, nothing trimmed, and an input of the wrong type counts as absent.
func CompareUpiRequest(check Object, request any) Object {
	text := ""
	var obj Object
	switch r := request.(type) {
	case string:
		text = r
	case Object:
		if l, ok := r["link"].(string); ok {
			text = l
		}
		obj = r
	}
	text = strings.ToValidUTF8(text, "\uFFFD")
	var links []string
	for _, l := range upiLink.FindAllString(text, -1) {
		l = strings.ReplaceAll(l, "&amp;", "&")
		seen := false
		for _, x := range links {
			seen = seen || x == l
		}
		if !seen {
			links = append(links, l)
		}
	}
	var q [][2]string
	if len(links) > 0 {
		q = parseQuery(links[0][strings.Index(links[0], "?")+1:])
		obj = nil
	}
	// Names are read in any case, and every value is kept: a request that states its amount twice is not trusted with either
	every := func(k string) []string {
		var out []string
		for _, kv := range q {
			if asciiLower(kv[0]) == k {
				out = append(out, kv[1])
			}
		}
		return out
	}
	one := func(k string) (string, bool) {
		if v := every(k); len(v) > 0 {
			return v[0], true
		}
		return "", false
	}
	if q == nil && obj == nil {
		return Object{"ok": false, "decision": "unknown", "amount_paise": nil, "payee": nil, "reasons": []string{"No UPI payment request was found to compare."}}
	}
	var payee any
	currency := ""
	var amount any
	var paise int64
	if q != nil {
		if v, ok := one("pa"); ok {
			payee = v
		}
		currency, _ = one("cu")
		if am, ok := one("am"); ok && upiAmount.MatchString(am) {
			f, _ := strconv.ParseFloat(am, 64)
			paise = int64(math.Round(f * 100))
			amount = paise
		}
	} else {
		if s, ok := obj["payee"].(string); ok {
			payee = strings.ToValidUTF8(s, "\uFFFD")
		}
		currency, _ = obj["currency"].(string)
		currency = strings.ToValidUTF8(currency, "\uFFFD")
		if op, ok := number(obj["amount_paise"]); ok && op == math.Trunc(op) && op >= 0 && op < 1e11 {
			paise = int64(op)
			amount = paise
		}
	}
	if currency == "" {
		currency = "INR"
	}
	allowed, _ := check["purchase"].(Object)
	if allowed == nil {
		allowed = Object{}
	}
	limV := allowed["amount_paise"]
	if limV == nil {
		limV = check["amount_paise"]
	}
	lim, hasLim := number(limV)
	maxP := math.Max(0, math.Floor(lim)) // below zero means nothing: zero
	reasons := []string{}
	status := str(check["status"])
	// An approval that ended (its hold ran out, or it was given back or withdrawn) allows nothing, whatever it once answered
	ended := status == "expired" || status == "released" || status == "declined" || status == "stopped"
	if !((str(check["decision"]) == "proceed" && !ended) || status == "held" || status == "paid") {
		reasons = append(reasons, "The check did not allow this payment.")
	}
	if amount == nil {
		reasons = append(reasons, "The request states no amount, so nothing limits what it takes.")
	} else if !hasLim { // fail closed
		reasons = append(reasons, "The check states no amount to compare it with.")
	} else if float64(paise) > maxP {
		m := int64(maxP) // in range: at least zero, and below an amount under 10^11
		reasons = append(reasons, "It asks "+rupees(paise)+", "+rupees(paise-m)+" more than the "+rupees(m)+" checked.")
	}
	want := strings.ToValidUTF8(str(allowed["payee"]), "\uFFFD")
	got, _ := payee.(string)
	if want != "" && got == "" {
		reasons = append(reasons, "It names no payee.")
	} else if want != "" && asciiLower(got) != asciiLower(want) {
		reasons = append(reasons, "It pays "+got+", not "+want+".")
	}
	if asciiLower(currency) != "inr" {
		reasons = append(reasons, "It is in "+currency+", not INR.")
	}
	for _, kw := range [][2]string{{"pa", "payee"}, {"am", "amount"}, {"cu", "currency"}} {
		distinct := map[string]bool{}
		for _, v := range every(kw[0]) {
			distinct[v] = true
		}
		if len(distinct) > 1 {
			reasons = append(reasons, "It states more than one "+kw[1]+", so what it would pay is unclear.")
		}
	}
	if len(links) > 1 {
		reasons = append(reasons, "It holds "+strconv.Itoa(len(links))+" different payment requests, so which one is paid is unclear.")
	}
	decision := "mismatch"
	if len(reasons) == 0 {
		decision = "match"
	} else if amount == nil && len(reasons) == 1 {
		decision = "unknown"
	}
	return Object{"ok": len(reasons) == 0, "decision": decision, "amount_paise": amount, "payee": payee, "reasons": reasons}
}

// asciiLower lowercases A-Z only. Go's strings.ToLower maps the Turkish İ to a plain i, which would let SWİGGY@icici
// pass for swiggy@icici; UPI addresses are ASCII, so nothing else is changed.
func asciiLower(s string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + 32
		}
		return r
	}, s)
}

// parseQuery reads a query string the way a browser's URLSearchParams does: '+' is a space, a bad %-escape is kept as
// written, and every name and value is kept in order.
func parseQuery(qs string) [][2]string {
	out := [][2]string{}
	for _, part := range strings.Split(qs, "&") {
		if part == "" {
			continue
		}
		k, v, _ := strings.Cut(part, "=")
		out = append(out, [2]string{formDecode(k), formDecode(v)})
	}
	return out
}

func formDecode(s string) string {
	s = strings.ReplaceAll(s, "+", " ")
	b := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) && isHex(s[i+1]) && isHex(s[i+2]) {
			n, _ := strconv.ParseUint(s[i+1:i+3], 16, 8)
			b = append(b, byte(n))
			i += 2
			continue
		}
		b = append(b, s[i])
	}
	if utf8.Valid(b) {
		return string(b)
	}
	return "\uFFFD" // not valid UTF-8: one replacement character, as in every other SDK
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

var plainDecimal = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?$`)

// number reads a JSON number, or a string that is a plain decimal; anything else is absent.
func number(v any) (float64, bool) {
	var f float64
	switch n := v.(type) {
	case float64:
		f = n
	case float32:
		f = float64(n)
	case int:
		f = float64(n)
	case int64:
		f = float64(n)
	case int32:
		f = float64(n)
	case string:
		if !plainDecimal.MatchString(n) {
			return 0, false
		}
		f, _ = strconv.ParseFloat(n, 64)
	default:
		return 0, false
	}
	return f, !math.IsNaN(f) && !math.IsInf(f, 0)
}

func str(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

// rupees formats paise the Indian way: ₹1,23,456.78, with no paise when there are none.
func rupees(p int64) string {
	sign := ""
	if p < 0 {
		sign, p = "-", -p
	}
	digits := strconv.FormatInt(p/100, 10)
	if len(digits) > 3 {
		head, tail := digits[:len(digits)-3], digits[len(digits)-3:]
		groups := []string{}
		for len(head) > 2 {
			groups = append([]string{head[len(head)-2:]}, groups...)
			head = head[:len(head)-2]
		}
		digits = strings.Join(append([]string{head}, groups...), ",") + "," + tail
	}
	out := "₹" + sign + digits
	if p%100 != 0 {
		out += fmt.Sprintf(".%02d", p%100)
	}
	return out
}
