"""Regression checks for the physical bundle delivery gate."""
import plistlib
import runpy
import subprocess
import unittest
from pathlib import Path
from unittest.mock import patch

verify = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'verify-ios-push.py'))['verify']


class PushSigningTests(unittest.TestCase):
    def check_bundle(self, signed, allowed):
        with patch('subprocess.run', return_value=subprocess.CompletedProcess([], 0, plistlib.dumps(signed))), patch(
            'subprocess.check_output', return_value=plistlib.dumps({'Entitlements': allowed})
        ):
            verify(Path('/bundle/Freddai.app'))

    def test_missing_signed_entitlement(self):
        with self.assertRaisesRegex(ValueError, 'missing a valid'):
            self.check_bundle({}, {'aps-environment': 'development'})

    def test_profile_without_push(self):
        with self.assertRaisesRegex(ValueError, 'does not authorize'):
            self.check_bundle({'aps-environment': 'development'}, {})

    def test_environment_mismatch(self):
        with self.assertRaisesRegex(ValueError, 'does not authorize'):
            self.check_bundle({'aps-environment': 'development'}, {'aps-environment': 'production'})

    def test_wrong_identity(self):
        with self.assertRaisesRegex(ValueError, 'identifiers differ'):
            self.check_bundle({'aps-environment': 'development', 'application-identifier': 'A'}, {'aps-environment': 'development', 'application-identifier': 'B'})

    def test_valid_development_and_distribution(self):
        for environment in ('development', 'production'):
            entitlements = {'aps-environment': environment, 'application-identifier': 'TEAM.com.freddai.companion'}
            self.check_bundle(entitlements, entitlements)


if __name__ == '__main__':
    unittest.main()
