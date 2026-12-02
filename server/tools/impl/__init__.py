from server.tools.impl.testdata_parser_tool import TestdataParserTool
from server.tools.impl.testdata_generator_tool import TestdataGeneratorTool
from server.tools.impl.zip_packager_tool import ZipPackagerTool
from server.tools.impl.testdata_verifier_api_tool import TestdataVerifierApiTool
from server.tools.impl.testdata_verifier_harness_tool import TestdataVerifierHarnessTool
from server.tools.impl.testdata_verifier_local_tool import TestdataVerifierLocalTool
from server.tools.impl.log_diagnoser_tool import LogDiagnoserTool
from server.tools.impl.html_to_text_converter_tool import HtmlToTextConverterTool
from server.tools.impl.diff_comparator_tool import DiffComparatorTool
from server.tools.impl.helpfile_report_tool import HelpfileReportTool
from server.tools.impl.helpfile_analyzer_tool import HelpfileAnalyzerTool
from server.tools.impl.portugal_plugin_parser_tool import PortugalPluginParserTool
from server.tools.impl.portugal_plugin_reporter_tool import PortugalPluginReporterTool
from server.tools.impl.portugal_plugin_fetcher_tool import PortugalPluginFetcherTool
from server.tools.impl.portugal_plugin_symbol_map_tool import PortugalPluginSymbolMapTool
from server.tools.impl.playcheck_verifier_tool import PlaycheckVerifierTool
from server.tools.impl.playcheck_portugal_verifier import PCPV_TOOLS

BUILTIN_TOOLS: list = [
    TestdataParserTool(),
    TestdataGeneratorTool(),
    ZipPackagerTool(),
    TestdataVerifierApiTool(),
    TestdataVerifierHarnessTool(),
    TestdataVerifierLocalTool(),
    LogDiagnoserTool(),
    HtmlToTextConverterTool(),
    DiffComparatorTool(),
    HelpfileReportTool(),
    HelpfileAnalyzerTool(),
    PortugalPluginParserTool(),
    PortugalPluginReporterTool(),
    PortugalPluginFetcherTool(),
    PortugalPluginSymbolMapTool(),
    PlaycheckVerifierTool(),
    *PCPV_TOOLS,  # pcpv_fetch_package / _preview / _upload / _play / _export / _verify / pcpv_run
]
__all__ = [
    "BUILTIN_TOOLS",
    "TestdataParserTool", "TestdataGeneratorTool", "ZipPackagerTool",
    "TestdataVerifierApiTool", "TestdataVerifierHarnessTool", "TestdataVerifierLocalTool",
    "LogDiagnoserTool", "HtmlToTextConverterTool", "DiffComparatorTool", "HelpfileReportTool", "HelpfileAnalyzerTool",
    "PortugalPluginParserTool", "PortugalPluginReporterTool", "PortugalPluginFetcherTool",
    "PortugalPluginSymbolMapTool",
    "PlaycheckVerifierTool",
    "PCPV_TOOLS",
]
