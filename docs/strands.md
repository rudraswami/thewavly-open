# Check proposed purchases with Strands Agents

Use TheWavly's MCP server as a tool provider in a Python Strands agent that
proposes purchases. The server checks a submitted proposal against recorded
user-authorized rules and returns `proceed`, `ask`, or `stop`.

The example below is a local, fictional checkout exercise. It uses the published
MCP package, needs no TheWavly or model credentials, and never sends a payment.

## Install

Use Python 3.12 and Node.js 20 or later, including `npx`.

```sh
python -m pip install strands-agents==1.71.0
```

Run in a fresh virtual environment and shell without TheWavly keys or registered
agent identity configured. The local MCP server runs in sandbox mode without an
API key. Its in-memory checks are unsigned and disappear on restart.

## Connect to the MCP tools

Save as `check_purchase.py` and run `python check_purchase.py`. This uses Strands'
MCP client directly, without invoking a model:

```python
import json

from mcp import stdio_client, StdioServerParameters
from strands.tools.mcp import MCPClient

mcp_client = MCPClient(
    lambda: stdio_client(
        StdioServerParameters(
            command="npx",
            args=["-y", "@thewavly/mcp@0.4.3"],
            env={"WAVLY_API_KEY": "", "WAVLY_MODE": "enforce"},
        )
    ),
    tool_filters={"allowed": ["wavly_create_mandate", "wavly_check_purchase"]},
    startup_timeout=60,
)

with mcp_client:
    tools = mcp_client.list_tools_sync()
    assert {tool.tool_name for tool in tools} == {
        "wavly_create_mandate", "wavly_check_purchase"
    }

    def call(name, args, call_id):
        reply = mcp_client.call_tool_sync(
            tool_use_id=call_id, name=name, arguments=args
        )
        assert reply["status"] == "success" and not reply["isError"], reply
        text = reply["content"][0]["text"]
        # The current MCP package appends a JSON object to its text result.
        return json.loads("{" + text.rsplit("\n\n{", 1)[1])

    mandate = call("wavly_create_mandate", {
        "instruction": "One pair of running shoes, UK 9, up to $80",
        "approved_by": "demo-user",
        "items": ["running shoes"],
        "currency": "USD",
        "max_amount": 80,
        "max_quantity": 1,
        "conditions": [{"term": "size", "equals": "UK 9"}],
    }, "mandate")
    assert mandate["sandbox"]

    for label, terms, expected in [
        ("matching size", {"size": "UK 9"}, "proceed"),
        ("changed size", {"size": "UK 10"}, "stop"),
        ("missing size", {}, "ask"),
    ]:
        check = call("wavly_check_purchase", {
            "mandate_id": mandate["mandate_id"],
            "item": "running shoes",
            "amount": 80,
            "currency": "USD",
            "quantity": 1,
            "terms": terms,
        }, label)
        assert check["sandbox"] and check["decision"] == expected, check
        print(f"{label}: {check['decision']}")
```

Expected output:

```text
matching size: proceed
changed size: stop
missing size: ask
```

All three proposals have the same price. A spending limit alone would not
distinguish them.

To use the same MCP client in an existing model-backed agent, pass it to
`Agent(tools=[mcp_client], model=your_configured_model)` outside the manual
context shown above. Strands manages the connection lifecycle. See the
[Strands MCP tools guide](https://strandsagents.com/docs/user-guide/sdk/tools/mcp-tools/)
for model-backed usage and lifecycle details. A model-backed run requires your
chosen provider configuration; the direct verification above does not use one.

## Enforcement boundary

These MCP tools provide advisory checks. They do not intercept all agent tools,
authorize a charge, or prevent bypass. A real checkout must enforce the decision
and verify the actual final order matches the checked proposal before payment.
Never treat an unsigned sandbox result as payment or delivery evidence. The
MCP server has no payment tool.

See the [MCP server documentation](../sdk/mcp/README.md) for configuration,
test keys and watch mode. The test above uses only the local sandbox.
