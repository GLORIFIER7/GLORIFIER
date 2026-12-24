# GLORIFIER Python SDK (initial Neural adapter)

This is an initial standard-library client for the explicitly mapped GLORIFIER Neural routes. It is not a universal SDK and does not imply that a Neural service is deployed or ready.

## Requirements

- Python 3.10+
- An HTTPS GLORIFIER Worker origin with the Neural adapter configured
- A caller-issued bearer token for task submission

Install the attested [0.1.0 release from PyPI](https://pypi.org/project/glorifier-neural-client/0.1.0/) with `python -m pip install glorifier-neural-client==0.1.0`. PyPI lists the wheel and source distribution attestations from [GitHub Actions run 45149109534](https://github.com/GLORIFIER7/GLORIFIER/actions/runs/45149109534/attempts/1). The published distribution installs the top-level `glorifier_neural_client` module; it does not install an `sdk.python` package.

## Example

```python
from glorifier_neural_client import GlorifierNeuralClient, GlorifierAPIError

client = GlorifierNeuralClient("https://api.example.com", token="YOUR_CALLER_TOKEN")
try:
    print(client.health())
    print(client.ready())  # HTTP 503 is surfaced as GlorifierAPIError
    # The task payload follows the canonical OpenAPI schema.
    # Submission is authenticated; health/readiness requests do not send the token.
    # print(client.submit_task({
    #     "task": "read_only_status",
    #     "purpose": "general",
    #     "require_approval": True,
    #     "action_class": "read_only",
    # }))
except GlorifierAPIError as exc:
    print("GLORIFIER request failed:", exc.status, exc.code, str(exc))
```

For a checkout of this repository, run the example from `sdk/python` or set that directory on `PYTHONPATH` before running it. Neither installation nor the example establishes live API readiness.

Never place a real token in source control, frontend code, issue comments, logs, or screenshots. Readiness failures are reported as errors, not silently converted to success.

## Contract tests

From this directory, run:

```sh
python -m unittest -v test_glorifier_neural_client.py
```

These tests mock HTTP responses; they do not verify a live service. Use a real staging origin only after its configuration and authorization have been reviewed.

For the unreleased source checkout, HTTP errors also expose `correlation_id` and `retry_after`; do not assume the published 0.1.0 package includes these fields.
