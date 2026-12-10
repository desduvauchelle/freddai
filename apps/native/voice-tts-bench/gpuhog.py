"""GPU load generator for contention tests: back-to-back large matmuls on the Metal GPU until killed."""
import mlx.core as mx
a = mx.random.normal((4096, 4096)).astype(mx.float16)
while True:
    mx.eval(a @ a)
