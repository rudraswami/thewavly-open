package wavly

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestCompareUpiRequest(t *testing.T) {
	held := Object{"decision": "proceed", "status": "held", "purchase": Object{"item": "Dinner", "amount_paise": 36329, "payee": "swiggy@icici"}}
	r := CompareUpiRequest(held, "Scan to pay: upi://pay?pa=swiggy@icici&pn=Swiggy&am=892.00&cu=INR&tr=ORD121")
	if r["decision"] != "mismatch" || !strings.Contains(r["reasons"].([]string)[0], "₹528.71 more than the ₹363.29 checked") {
		t.Fatalf("the #121 request must be held back: %v", r)
	}
	if r := CompareUpiRequest(held, "upi://pay?pa=SWIGGY@icici&am=363.29"); r["decision"] != "match" || r["amount_paise"] != int64(36329) {
		t.Fatalf("the checked amount matches: %v", r)
	}
	if r := CompareUpiRequest(held, Object{"payee": "swiggy@icici", "amount_paise": 36329.0}); r["decision"] != "match" {
		t.Fatalf("an object request matches: %v", r)
	}
	if got := rupees(1234567890); got != "₹1,23,45,678.90" {
		t.Fatalf("Indian grouping: %s", got)
	}
}

// Run by the cross-SDK parity test with the shared cases, so Go answers exactly as JavaScript does.
func TestCompareUpiRequestShared(t *testing.T) {
	in, out := os.Getenv("WAVLY_UPI_CASES"), os.Getenv("WAVLY_UPI_OUT")
	if in == "" || out == "" {
		t.Skip("WAVLY_UPI_CASES and WAVLY_UPI_OUT are not set")
	}
	raw, err := os.ReadFile(in)
	if err != nil {
		t.Fatal(err)
	}
	var cases [][2]any
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	results := make([]Object, len(cases))
	for i, c := range cases {
		check, _ := c[0].(Object)
		results[i] = CompareUpiRequest(check, c[1])
	}
	b, _ := json.Marshal(results)
	if err := os.WriteFile(out, b, 0o600); err != nil {
		t.Fatal(err)
	}
}
