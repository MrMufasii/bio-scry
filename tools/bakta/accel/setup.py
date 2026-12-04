from setuptools import Extension, setup

setup(
    name="bakta_accel",
    version="1.0",
    py_modules=["bakta_fast"],
    ext_modules=[Extension("bakta_accel", ["bakta_accel.c"], extra_compile_args=["-O3", "-ffp-contract=off"])],
)
