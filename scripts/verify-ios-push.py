#!/usr/bin/env python3
"""Verify the actual signed physical-device bundle, not just source entitlements."""
import plistlib
import subprocess
import sys
from pathlib import Path


def verify(app):
    signature = subprocess.run(
        ['codesign', '-d', '--entitlements', ':-', str(app)],
        capture_output=True, check=True,
    )
    entitlements = plistlib.loads(signature.stdout)
    environment = entitlements.get('aps-environment')
    if environment not in ('development', 'production'):
        raise ValueError('Signed companion is missing a valid aps-environment entitlement.')
    profile = plistlib.loads(subprocess.check_output(
        ['security', 'cms', '-D', '-i', str(app / 'embedded.mobileprovision')],
        stderr=subprocess.DEVNULL,
    ))
    allowed = profile['Entitlements']
    if allowed.get('aps-environment') != environment:
        raise ValueError('Provisioning profile does not authorize the signed push environment. Enable Push Notifications for com.freddai.companion and refresh signing in Xcode.')
    if allowed.get('application-identifier') != entitlements.get('application-identifier'):
        raise ValueError('Provisioning profile and signed application identifiers differ.')
    print(f'Verified signed companion push entitlement and profile: {environment}.')


if __name__ == '__main__':
    try:
        verify(Path(sys.argv[1]))
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError, plistlib.InvalidFileException) as error:
        raise SystemExit(f'iOS push verification failed: {error}')
