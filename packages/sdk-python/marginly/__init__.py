"""Marginly SDK for Python. Standard library only.

    from marginly import Marginly
    marginly = Marginly(api_key=os.environ["MARGINLY_KEY"], endpoint="https://collector.example.com")
    client = marginly.wrap_openai(OpenAI())
    with marginly.context(user_id="u_42", feature="chat"):
        client.chat.completions.create(...)

Guarantees:
  * Marginly being slow, down or wrong never breaks or delays your LLM call (fail-open).
    The only exception raised on purpose is BudgetExceeded, for hard caps you configured.
  * Only metadata is sent: model, token counts, latency, status and your tags.
    Never prompts or responses.
"""

from .client import BudgetExceeded, Marginly, uuid7

__all__ = ["Marginly", "BudgetExceeded", "uuid7"]
__version__ = "0.1.0"
