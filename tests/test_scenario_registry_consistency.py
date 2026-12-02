"""The scenario is declared in three places that must agree (Design Doc 10.2):
src/harness/intentRouter.ts (SCENARIOS), src/harness/pipelineRegistry.ts (PIPELINES) and
server/api/tools_router.py (SCENARIO_PLUGINS) - and every plugin named must be a registered backend Plugin."""
import re
from pathlib import Path

import server.main  # noqa: F401  (imports the routers in the right order)
from server.api.tools_router import SCENARIO_PLUGINS
from server.tools.impl import BUILTIN_TOOLS

SRC = Path(__file__).resolve().parents[1] / "src" / "harness"


def _scenarios() -> dict[str, dict]:
    text = (SRC / "intentRouter.ts").read_text(encoding="utf-8")
    body = text[text.index("export const SCENARIOS"):text.index("// ── Agent content map")]
    out = {}
    for block in re.split(r"\n  \{", body)[1:]:
        sid = re.search(r'\bid:\s*"([^"]+)"', block).group(1)
        out[sid] = {
            "pipeline": re.search(r'pipelineId:\s*"([^"]+)"', block).group(1),
            "plugins": set(re.findall(r'"([^"]+)"', re.search(r"requiredPlugins:\s*\[([^\]]*)\]", block).group(1))),
        }
    return out


def _pipelines() -> dict[str, set[str]]:
    text = (SRC / "pipelineRegistry.ts").read_text(encoding="utf-8")
    body = text[text.index("export const PIPELINES"):text.index("// ── Query Utility Functions")]
    starts = [(m.start(), m.group(1)) for m in re.finditer(r'\n  \{\s*\n\s*id:\s*"([^"]+)"', body)]
    out = {}
    for i, (pos, pid) in enumerate(starts):
        chunk = body[pos:starts[i + 1][0] if i + 1 < len(starts) else len(body)]
        out[pid] = set(re.findall(r'plugin:\s*"([^"]+)"', chunk))
    return out


def test_three_registries_agree():
    scenarios, pipelines = _scenarios(), _pipelines()
    registered = {t.info.name for t in BUILTIN_TOOLS}
    assert set(scenarios) == set(SCENARIO_PLUGINS)
    assert "pc_portugal_outcome" in scenarios
    for sid, s in scenarios.items():
        assert s["plugins"] == set(SCENARIO_PLUGINS[sid]), sid
        assert s["pipeline"] in pipelines, sid
        assert pipelines[s["pipeline"]] <= s["plugins"], sid      # a stage only runs plugins the scenario allows
        assert s["plugins"] <= registered, (sid, s["plugins"] - registered)
