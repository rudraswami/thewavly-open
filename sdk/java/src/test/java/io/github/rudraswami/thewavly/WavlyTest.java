package io.github.rudraswami.thewavly;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** Runs without a test framework: java WavlyTest. Exits non-zero on the first failure. */
public final class WavlyTest {
  static int passed = 0;

  static void check(boolean ok, String what) {
    if (!ok) { System.err.println("FAIL: " + what); System.exit(1); }
    passed++;
  }

  static String sign(String secret, String body, long ts) throws Exception {
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
    StringBuilder hex = new StringBuilder();
    for (byte b : mac.doFinal((ts + "." + body).getBytes(StandardCharsets.UTF_8))) hex.append(String.format("%02x", b));
    return "t=" + ts + ",v1=" + hex;
  }

  static boolean throwsAny(Runnable r) { try { r.run(); return false; } catch (RuntimeException e) { return true; } }

  public static void main(String[] args) throws Exception {
    // Run by the cross-SDK parity test: the shared cases in on stdin, the answers out, so Java answers as JavaScript does
    if (args.length > 0 && args[0].equals("upi-cases")) {
      List<Object> answers = new ArrayList<>();
      for (Object c : (List<?>) Wavly.Json.read(new String(System.in.readAllBytes(), StandardCharsets.UTF_8))) {
        @SuppressWarnings("unchecked") Map<String, Object> chk = (Map<String, Object>) ((List<?>) c).get(0);
        answers.add(Wavly.compareUpiRequest(chk, ((List<?>) c).get(1)));
      }
      System.out.write(Wavly.Json.write(answers).getBytes(StandardCharsets.UTF_8));
      System.out.flush();
      return;
    }
    check(throwsAny(() -> new Wavly("pk_nope")), "a non-secret key is refused");
    for (String ok : new String[] { "https://thewavly.com", "https://wavly.example/api/", "http://localhost:3000", "http://127.0.0.1:9", "http://[::1]:8080" })
      check(!throwsAny(() -> new Wavly("sk_test_x", ok, 0, Duration.ofSeconds(1))), "base URL " + ok + " is accepted");
    for (String bad : new String[] { "http://thewavly.com", "thewavly.com", "ftp://thewavly.com", "https://user:pw@thewavly.com", "https://thewavly.com/?a=1", "http://127.example.com", "http://127.0.0.1.nip.io" })
      check(throwsAny(() -> new Wavly("sk_test_x", bad, 0, Duration.ofSeconds(1))), "base URL " + bad + " is refused");

    // A UPI payment request is compared with the check before anyone pays it (Swiggy MCP issue #121)
    Map<String, Object> held = Wavly.obj("decision", "proceed", "status", "held", "purchase", Wavly.obj("item", "Dinner", "amount_paise", 36329, "payee", "swiggy@icici"));
    Map<String, Object> upi = Wavly.compareUpiRequest(held, "Scan to pay: upi://pay?pa=swiggy@icici&am=892.00&cu=INR");
    check("mismatch".equals(upi.get("decision")) && upi.get("reasons").toString().contains("₹528.71 more than the ₹363.29 checked"), "the #121 request is held back");
    check("match".equals(Wavly.compareUpiRequest(held, "upi://pay?pa=SWIGGY@icici&am=363.29").get("decision")), "the checked amount matches");
    check("₹1,23,45,678.90".equals(Wavly.rupees(1234567890L)), "Indian digit grouping");

    // JSON round trip, including Indian text and escapes
    Map<String, Object> o = Wavly.obj("item", "साड़ी \"silk\"", "amount_paise", 249900, "ok", true, "list", List.of(1, 2));
    @SuppressWarnings("unchecked") Map<String, Object> back = (Map<String, Object>) Wavly.Json.read(Wavly.Json.write(o));
    check("साड़ी \"silk\"".equals(back.get("item")) && Long.valueOf(249900).equals(back.get("amount_paise")) && Boolean.TRUE.equals(back.get("ok")), "JSON round trip");

    // Canonical JSON matches JavaScript's: sorted keys, short escapes
    check("{\"a\":[1,{\"a\":true,\"b\":\"x\\ny\"}],\"z\":\"₹\"}".equals(Wavly.canonical(Wavly.obj("z", "₹", "a", List.of(1, Wavly.obj("b", "x\ny", "a", true))))), "canonical JSON sorts keys at every level");

    // Webhooks
    String body = "{\"type\":\"check.created\",\"data\":{\"id\":\"chk_1\"}}";
    long now = System.currentTimeMillis() / 1000;
    check("check.created".equals(Wavly.verifyWebhook(body, sign("whsec_x", body, now), "whsec_x", 300).get("type")), "a good webhook verifies");
    String good = sign("whsec_x", body, now);
    check(throwsAny(() -> Wavly.verifyWebhook(body + " ", good, "whsec_x", 300)), "a changed webhook body fails");
    String old = sign("whsec_x", body, now - 3600);
    check(throwsAny(() -> Wavly.verifyWebhook(body, old, "whsec_x", 300)), "an old webhook fails");

    // Retries keep the idempotency key; errors carry code, field and request id
    List<String> keys = new ArrayList<>();
    HttpServer srv = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    srv.createContext("/v1/checks", ex -> {
      keys.add(ex.getRequestHeaders().getFirst("Idempotency-Key"));
      byte[] out = (keys.size() == 1 ? "{\"error\":{\"code\":\"unavailable\",\"message\":\"again\"}}" : "{\"id\":\"chk_1\",\"decision\":\"proceed\"}").getBytes(StandardCharsets.UTF_8);
      ex.sendResponseHeaders(keys.size() == 1 ? 503 : 200, out.length); ex.getResponseBody().write(out); ex.close();
    });
    srv.createContext("/v1/mandates", ex -> {
      byte[] out = "{\"error\":{\"code\":\"invalid_field\",\"message\":\"bad\",\"field\":\"rules.items\",\"request_id\":\"req_1\"}}".getBytes(StandardCharsets.UTF_8);
      ex.sendResponseHeaders(422, out.length); ex.getResponseBody().write(out); ex.close();
    });
    srv.start();
    Wavly local = new Wavly("sk_test_x", "http://127.0.0.1:" + srv.getAddress().getPort(), 2, Duration.ofSeconds(5));
    check("proceed".equals(local.checks().create(Wavly.obj("mandate", "mdt_1")).get("decision")), "a retried request succeeds");
    check(keys.size() == 2 && keys.get(0) != null && keys.get(0).equals(keys.get(1)), "a retried write reuses its idempotency key");
    try { local.mandates().create(Wavly.obj()); check(false, "an error answer throws"); }
    catch (Wavly.WavlyException e) { check(e.status == 422 && "invalid_field".equals(e.code) && "rules.items".equals(e.field) && "req_1".equals(e.requestId), "errors carry code, field and request id"); }
    srv.stop(0);

    // Against a live TheWavly instance, when the Node test suite provides one
    String base = System.getenv("WAVLY_TEST_BASE_URL"), key = System.getenv("WAVLY_TEST_KEY");
    if (base != null && key != null) {
      Wavly s = new Wavly(key, base, 2, Duration.ofSeconds(15));
      Map<String, Object> m = s.mandates().create(Wavly.obj("instruction", "Buy Amma a saree for up to ₹2,500", "approved_by", "user_java",
          "rules", Wavly.obj("items", List.of("Saree"), "max_amount_paise", 250000, "payees", List.of("sarees@okhdfc"))));
      Map<String, Object> ok = s.checks().create(Wavly.obj("mandate", m.get("id"), "purchase", Wavly.obj("item", "Saree", "amount_paise", 249900, "payee", "sarees@okhdfc")));
      check("proceed".equals(ok.get("decision")), "live: a matching purchase proceeds");
      Map<String, Object> stop = s.checks().create(Wavly.obj("mandate", m.get("id"), "purchase", Wavly.obj("item", "Saree", "amount_paise", 100000, "payee", "ｓａｒｅｅｓ@okhdfc")));
      check("stop".equals(stop.get("decision")), "live: a look-alike payee stops");
      check(ok.get("id").equals(s.checks().retrieve((String) ok.get("id")).get("id")), "live: retrieve");
      check("UPI-JAVA-1".equals(s.checks().reportOutcome((String) ok.get("id"), Wavly.obj("status", "paid", "payment_reference", "UPI-JAVA-1")).get("payment_reference")), "live: outcome");

      // A registered agent: checks signed in Java verify, and the store gets the headers
      String handle = "java-agent-" + (System.nanoTime() % 1_000_000_000L);
      s.registry().register(Wavly.obj("handle", handle, "name", "Java Agent", "website", "java-agent.in"));
      java.security.KeyPair kp = java.security.KeyPairGenerator.getInstance("Ed25519").generateKeyPair();
      byte[] pk8 = kp.getPrivate().getEncoded(), x509 = kp.getPublic().getEncoded();
      java.util.Base64.Encoder b64 = java.util.Base64.getUrlEncoder().withoutPadding();
      String x = b64.encodeToString(java.util.Arrays.copyOfRange(x509, x509.length - 32, x509.length));
      Map<String, Object> jwk = Wavly.obj("kty", "OKP", "crv", "Ed25519", "x", x, "d", b64.encodeToString(java.util.Arrays.copyOfRange(pk8, pk8.length - 32, pk8.length)));
      Map<String, Object> added = s.registry().addKey(handle, Wavly.obj("jwk", Wavly.obj("kty", "OKP", "crv", "Ed25519", "x", x)));
      check(Wavly.keyId(jwk).equals(added.get("kid")), "live: the SDK computes the same key id as TheWavly");
      Wavly agent = s.withAgent(handle, jwk);
      Map<String, Object> m2 = agent.mandates().create(Wavly.obj("instruction", "A kit up to ₹600", "approved_by", "java_user", "rules", Wavly.obj("items", List.of("Masala dosa kit"), "max_amount_paise", 60000)));
      Map<String, Object> signed = agent.checks().create(Wavly.obj("mandate", m2.get("id"), "purchase", Wavly.obj("item", "Masala dosa kit", "amount_paise", 56100, "terms", Wavly.obj("veg", true, "note", "line1\nline2"))));
      @SuppressWarnings("unchecked") Map<String, Object> av = (Map<String, Object>) signed.get("agent_verification");
      check("verified".equals(av.get("status")) && Boolean.TRUE.equals(av.get("registry")), "live: a check signed in Java verifies as the registered agent");
      Map<String, String> h = Wavly.checkoutHeaders(signed, handle);
      check(handle.equals(h.get("Wavly-Agent")), "live: checkout headers");
      check(Boolean.FALSE.equals(Wavly.verifyOrder(base, handle, h.get("Wavly-Payment-Token")).get("accept")), "live: an agent without a proved website is not accepted");
      Map<String, Object> terms = Wavly.obj("veg", true, "note", "line1\nline2");
      check(throwsAny(() -> Wavly.redeemPaymentToken(base, h.get("Wavly-Payment-Token"), 56100, null, "JAVA-ORDER-1", Wavly.obj("item", "Masala dosa kit", "quantity", 2, "terms", terms))), "live: an order that changed after the check is refused");
      check("paid".equals(Wavly.redeemPaymentToken(base, h.get("Wavly-Payment-Token"), 56100, null, "JAVA-ORDER-1", Wavly.obj("item", "Masala dosa kit", "quantity", 1, "terms", terms)).get("status")), "live: redeem once");
      check(throwsAny(() -> Wavly.redeemPaymentToken(base, h.get("Wavly-Payment-Token"), 56100, null, "JAVA-ORDER-2")), "live: a token pays once");
      check(throwsAny(() -> Wavly.checkoutHeaders(Wavly.obj(), handle)), "a check without a token has no headers");
      // A card payment in dollars, for a whole cart: redeemed in its own currency, and given back when the charge fails
      Wavly usd = new Wavly(key, base, 2, java.time.Duration.ofSeconds(15));
      Map<String, Object> um = usd.mandates().create(Wavly.obj("instruction", "Milk and bread, up to $10", "approved_by", "java_usd",
          "rules", Wavly.obj("items", List.of("Milk", "Bread"), "currency", "USD", "max_amount_paise", 1000)));
      List<Object> cart = List.of(Wavly.obj("item", "Milk", "quantity", 2), Wavly.obj("item", "Bread", "quantity", 1));
      Map<String, Object> uc = usd.checks().create(Wavly.obj("mandate", um.get("id"), "purchase", Wavly.obj("items", cart, "amount_paise", 900, "currency", "USD")));
      check("proceed".equals(uc.get("decision")), "live: a dollar cart proceeds");
      String ut = (String) ((Map<?, ?>) uc.get("payment_token")).get("token");
      check(throwsAny(() -> Wavly.redeemPaymentToken(base, ut, 900, null, "JAVA-USD-1")), "live: a dollar approval is not redeemed in rupees");
      check(throwsAny(() -> Wavly.redeemPaymentToken(base, ut, Wavly.obj("amount_paise", 900, "currency", "USD", "payment_reference", "JAVA-USD-1", "order", Wavly.obj("items", cart.subList(0, 1))))), "live: a cart that lost a line is refused");
      Map<String, Object> ur = Wavly.redeemPaymentToken(base, ut, Wavly.obj("amount_paise", 900, "currency", "USD", "payment_reference", "JAVA-USD-1", "order", Wavly.obj("items", cart)));
      check("paid".equals(ur.get("status")), "live: redeem a dollar cart");
      check("released".equals(Wavly.releasePaymentToken(base, ut, (String) ur.get("release_key"), "card declined").get("status")), "live: give the approval back");
      System.out.println("live checks ran");
    }
    System.out.println("ok " + passed + " checks");
  }
}
