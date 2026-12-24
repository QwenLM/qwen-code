FROM ghcr.io/laude-institute/t-bench/python-3-13:20250620
WORKDIR /app
RUN python3 -m pip install --no-cache-dir pytest==8.4.1
COPY fixture.py .
RUN python3 fixture.py seed
