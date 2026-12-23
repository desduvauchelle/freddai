#!/usr/bin/env python3
"""Adds the CloudKit entitlements to the generated iOS entitlements file, only when FREDDAI_IOS_CLOUDKIT=1.

Run after `tauri ios init` (which regenerates the file from project.yml, so a disabled build never carries them).
Env: FREDDAI_IOS_CLOUDKIT=1 enables; FREDDAI_CLOUDKIT_CONTAINER (default iCloud.com.freddai.companion);
FREDDAI_IOS_CLOUDKIT_ENV (Production|Development, default Production). docs/cloudkit-push.md.
"""
import os
import plistlib
import sys

path = sys.argv[1] if len(sys.argv) > 1 else 'apps/native/src-tauri/gen/apple/freddai-native_iOS/freddai-native_iOS.entitlements'
if os.environ.get('FREDDAI_IOS_CLOUDKIT') != '1':
    print('cloudkit: disabled')
    sys.exit(0)
container = os.environ.get('FREDDAI_CLOUDKIT_CONTAINER') or 'iCloud.com.freddai.companion'
env = os.environ.get('FREDDAI_IOS_CLOUDKIT_ENV') or 'Production'
if env not in ('Production', 'Development'):
    sys.exit(f'FREDDAI_IOS_CLOUDKIT_ENV must be Production or Development (got {env!r})')
with open(path, 'rb') as f:
    entitlements = plistlib.load(f)
entitlements['com.apple.developer.icloud-container-identifiers'] = [container]
entitlements['com.apple.developer.icloud-services'] = ['CloudKit']
entitlements['com.apple.developer.icloud-container-environment'] = env
with open(path, 'wb') as f:
    plistlib.dump(entitlements, f)
print(f'cloudkit: enabled container={container} env={env}')
