import tempfile
import unittest
from pathlib import Path
import licenses


class LicensesTest(unittest.TestCase):
    def test_collect_licenses_includes_all_required_sources_and_fails_on_missing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'repo'
            dolphin = Path(temporary) / 'dolphin'
            root.mkdir()
            (dolphin / 'Data' / 'Sys' / 'GC').mkdir(parents=True)
            (root / 'LICENSE').write_text('GPLv2+ wrapper text\n', encoding='utf-8')
            (dolphin / 'COPYING').write_text('GPLv2+ dolphin text\n', encoding='utf-8')
            (dolphin / 'Data' / 'Sys' / 'GC' / 'font-licenses.txt').write_text('Font licenses\n', encoding='utf-8')
            em_license = Path(temporary) / 'emscripten-LICENSE'
            em_license.write_text('MIT/NCSA text\n', encoding='utf-8')
            output = Path(temporary) / 'LICENSE'

            licenses.collect_licenses(root, output, dolphin, em_license)
            bundle = output.read_text(encoding='utf-8')
            self.assertIn('wasm-dolphin/LICENSE', bundle)
            self.assertIn('dolphin/COPYING', bundle)
            self.assertIn('dolphin/Data/Sys/GC/font-licenses.txt', bundle)
            self.assertIn('emscripten/LICENSE', bundle)

            with self.assertRaises(SystemExit) as missing_em:
                licenses.collect_licenses(root, output, dolphin, Path(temporary) / 'missing-em')
            self.assertIn('LICENSE_SOURCE_MISSING', str(missing_em.exception))

            (dolphin / 'Data' / 'Sys' / 'GC' / 'font-licenses.txt').unlink()
            with self.assertRaises(SystemExit) as missing_font:
                licenses.collect_licenses(root, output, dolphin, em_license)
            self.assertIn('LICENSE_SOURCE_MISSING', str(missing_font.exception))
