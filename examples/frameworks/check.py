"""Runs each Python framework's guarded tool the way the framework calls it, without a model.

    python -m venv .venv && .venv/bin/pip install -r requirements.txt
    WAVLY_API_KEY=sk_test_… .venv/bin/python check.py
    WAVLY_API_KEY=sk_test_… .venv/bin/python check.py --only "Pydantic AI,CrewAI"     # just these

It approves on the user's behalf, so it refuses live keys.
"""
import asyncio
import importlib
import importlib.util
import json
import os
import sys
import urllib.request

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")
os.environ.pop("WAVLY_MODE", None)  # the first pass enforces; the watch pass below sets it
if not os.environ.get("WAVLY_API_KEY", "").startswith("sk_test_"):
    sys.exit("Set WAVLY_API_KEY to a test key (sk_test_…)")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from thewavly import Wavly  # noqa: E402

import shop  # noqa: E402

wavly = Wavly(os.environ["WAVLY_API_KEY"], base_url=os.environ.get("WAVLY_BASE_URL", "https://thewavly.com"))


def new_mandate() -> str:
    return wavly.mandates.create({"instruction": "Two Oreo shakes from Demo Kitchen, up to ₹500", "approved_by": "u1",
                                  "rules": {"items": ["Food order"], "max_amount_paise": 50000, "payees": ["demokitchen@okhdfc"]}})["id"]


def approve(url: str) -> None:
    urllib.request.urlopen(urllib.request.Request(url, data=b"decision=approve", method="POST",
                                                  headers={"Content-Type": "application/x-www-form-urlencoded"}))


def langchain(t):
    return lambda a: t.invoke(a)


def openai_agents(t):
    from agents.tool_context import ToolContext

    def call(a):
        ctx = ToolContext(context=None, tool_name=t.name, tool_call_id="c1", tool_arguments=json.dumps(a))
        out = asyncio.run(t.on_invoke_tool(ctx, json.dumps(a)))
        return out if isinstance(out, dict) else json.loads(out)
    return call


def crewai(t):
    return lambda a: t.run(**a)


def google_adk(fn):
    # ADK wraps a plain function as a FunctionTool; this runs it the way ADK does, without a model
    from google.adk.tools import FunctionTool
    t = FunctionTool(fn)
    decl = t._get_declaration()
    schema = decl.parameters_json_schema or (decl.parameters.model_dump(exclude_none=True) if decl.parameters else {})
    assert decl.name == "place_order" and schema.get("required") == ["cart_id"], decl  # the guard keeps the signature
    return lambda a: asyncio.run(t.run_async(args=a, tool_context=None))


def pydantic_ai(fn):
    # A scripted model calls the tool, so the call goes through Pydantic AI's own tool handling
    from pydantic_ai import Agent
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import FunctionModel

    def call(a):
        def model(messages, info):
            if not any(isinstance(p, ToolReturnPart) for m in messages for p in getattr(m, "parts", [])):
                return ModelResponse(parts=[ToolCallPart("place_order", a)])
            return ModelResponse(parts=[TextPart("done")])
        result = Agent(FunctionModel(model), tools=[fn]).run_sync("Order my cart")
        returns = [p.content for m in result.all_messages() for p in getattr(m, "parts", []) if isinstance(p, ToolReturnPart)]
        return returns[0]
    return call


EXAMPLES = [("LangChain", "langchain_tool", langchain), ("OpenAI Agents", "openai_agents_tool", openai_agents),
            ("CrewAI", "crewai_tool", crewai), ("Google ADK", "google_adk_tool", google_adk), ("Pydantic AI", "pydantic_ai_tool", pydantic_ai)]
only = [n.strip() for n in sys.argv[sys.argv.index("--only") + 1].split(",")] if "--only" in sys.argv else None
for n in only or []:
    if n not in [e[0] for e in EXAMPLES]:
        sys.exit("No example called %s. Choose from: %s" % (n, ", ".join(e[0] for e in EXAMPLES)))

if not only and importlib.util.find_spec("crewai") is None:
    # CrewAI needs its own environment (requirements-crewai.txt), because it pins an older openai package
    print("--  CrewAI         not installed here; see requirements-crewai.txt, then check.py --only CrewAI")
    EXAMPLES = [e for e in EXAMPLES if e[0] != "CrewAI"]

for name, module, runner in [e for e in EXAMPLES if not only or e[0] in only]:
    os.environ["WAVLY_MANDATE"] = new_mandate()  # read when the example module is imported
    shop.ORDERS.clear()
    call = runner(importlib.import_module(module).place_order)
    assert call({"cart_id": "cart_2"})["decision"] == "stop", name
    ask = call({"cart_id": "cart_1"})
    assert ask["decision"] == "ask" and shop.ORDERS == [], name
    approve(ask["approval_url"])
    done = call({"cart_id": "cart_1"})
    assert done["order_id"] == "ord_1" and "/verify#" in done["wavly"]["verify_url"], name
    print("ok  %-14s stop → ask → approved → ordered  receipt %s" % (name, done["wavly"]["check_id"]))

# Watch mode: the same tools with WAVLY_MODE=watch. Every order goes through, and TheWavly only records what it would
# have said. A check that could not be recorded is reported to on_watch_error, so none may arrive.
os.environ["WAVLY_MODE"] = "watch"
for name, module, runner in [e for e in EXAMPLES if not only or e[0] in only]:
    os.environ["WAVLY_MANDATE"] = new_mandate()
    shop.ORDERS.clear()
    m = importlib.reload(importlib.import_module(module))
    skipped = []
    m.wavly.on_watch_error = skipped.append
    call = runner(m.place_order)
    assert call({"cart_id": "cart_2"})["order_id"] == "ord_1", name
    assert call({"cart_id": "cart_1"})["order_id"] == "ord_2", name
    assert skipped == [], "%s watch: %s" % (name, skipped)
    print("ok  %-14s watch mode: both orders placed, each recorded as a watch-only check" % name)
