"""Unit tests for audio_device.py (no audio device needed): python3 test_audio_device.py"""
import unittest

from audio_device import describe_output_device, device_changed

SPK = {"index": 2, "name": "MacBook Pro Speakers", "default_samplerate": 48000.0, "max_output_channels": 2}
HP = {"index": 5, "name": "AirPods Pro", "default_samplerate": 24000.0, "max_output_channels": 1}


class AudioDeviceTests(unittest.TestCase):
    def test_describe(self):
        self.assertEqual(describe_output_device(SPK),
                         {"device": "MacBook Pro Speakers", "device_index": 2, "device_rate": 48000.0})

    def test_first_stream_is_unchanged(self):
        self.assertFalse(device_changed(None, describe_output_device(SPK)))

    def test_same_device_unchanged(self):
        self.assertFalse(device_changed(describe_output_device(SPK), describe_output_device(SPK)))

    def test_different_device_changed(self):
        self.assertTrue(device_changed(describe_output_device(SPK), describe_output_device(HP)))

    def test_same_name_new_index_changed(self):
        moved = dict(SPK, index=7)
        self.assertTrue(device_changed(describe_output_device(SPK), describe_output_device(moved)))


if __name__ == "__main__":
    unittest.main()
