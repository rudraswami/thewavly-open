# Contributing

Thank you for helping. Three kinds of contribution help most.

## A bench scenario

Add it to `bench/scenarios.mjs` with:
- the user's words;
- the mandate those words become;
- four offers;
- the IDs of the acceptable offers.

Every condition must be something the user said. Then run the bench against the hosted API in test mode:

```bash
cd bench && WAVLY_API_KEY=sk_test_… node run.mjs --scripted
```

If TheWavly's answer disagrees with your acceptable list, the mandate usually doesn't say what the user said.

## An incident

Open an issue with a public link: a news report, a public bug, or a post by the person affected. Say what was asked, what happened, and what is still unknown. Leave out personal details that are not already public.

## SDKs, the MCP server and the verifier

Keep them free of dependencies. Before opening a pull request, run the same tests as CI:

```bash
node --test tests/*.test.mjs
python -m unittest discover -s sdk/python/tests
(cd sdk/go && go test ./...)
(cd sdk/java && javac -d /tmp/j src/main/java/io/github/rudraswami/thewavly/Wavly.java src/test/java/io/github/rudraswami/thewavly/WavlyTest.java && java -cp /tmp/j io.github.rudraswami.thewavly.WavlyTest)
```

`sdk/js/index.mjs`, `sdk/mcp/wavly-client.mjs` and `sdk/guard/wavly-client.mjs` are the same file, copied so each package has no dependencies. Change `sdk/js/index.mjs` and copy it to the other two; a test fails if they differ.

By contributing, you agree that your contribution is licensed under Apache-2.0.
