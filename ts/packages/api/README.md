# TypeAgent HTTP API

## Overview

TypeAgent API is a HTTP+WS API server for **TypeAgent sample code**. It explores architectures for building distributed _interactive agents_ with _natural language interfaces_ using structured prompting and LLM. This interface shows developers one way of broadening the reach of Agents to web-enabled devices such as internet browsers, mobile phones, and IOT connected devices.

## Running

After setting up and building at the workspace root, there are several ways to start the server.

### Locally

The server can be started with `npm run start` in this package's directory. Then connect to `http://localhost:3000` using a web browser. If you want to load the Shell interface in the browser window you want to open `http://localhost:3000/chatView.html`

It binds loopback (`127.0.0.1`) so a local run isn't reachable from the network.
Apart from the token on `/action/` described below, the server has no
authentication: anything that can reach the port can use the dispatcher
WebSocket with your permissions - send mail from your account, read your
files, drive your browser. Set `host` in `data/config.json`, or
`TYPEAGENT_API_HOST` (which wins), to bind another address, and only do so
behind a network boundary you control.

Every HTTP request and WebSocket upgrade must name this server in its `Host`
header; anything else is refused with `421 Misdirected Request`. Accepted
hostnames are loopback names, a specific (non-wildcard) `host` bind address,
the hostnames of `TYPEAGENT_API_ALLOWED_ORIGINS`, and any listed in
`TYPEAGENT_API_ALLOWED_HOSTS` (comma separated, e.g.
`typeagent.local,192.168.1.10`).

The `/action/` endpoint and the dispatcher WebSocket also refuse requests that a
web page could have caused (checked via the `Origin` and `Sec-Fetch-Site`
headers), so a site the user visits can't drive the server through the browser.
A hosted deployment serves the chat view from its own hostname, so set
`TYPEAGENT_API_ALLOWED_ORIGINS` (comma separated, e.g.
`https://typeagent.example.com`) to the origins browsers will load it from -
otherwise only loopback origins are accepted and the browser client gets a 403.

Static files are served with `Access-Control-Allow-Origin` echoing the request's
origin, but only when that origin passes the same allowlist; every other request
gets no CORS header. The clients that need these files load them from the page
this server itself served, so they are same-origin and need no header. (This
previously went out as `*`, which let any site on the web read them.)

#### Submitting actions

`/action/` accepts only `POST` with a JSON body and an
`Authorization: Bearer <token>` header. A web page can't attach that header to
a cross-origin request without a CORS preflight the server never approves, and
it can't learn the token. The token is `TYPEAGENT_API_ACTION_TOKEN` when that
is set, which is how remote clients such as IOT devices are configured.
Otherwise the server generates a new token at each start and writes it to
`api-action-token` in the instance directory (the startup log prints the
path), readable by the current account:

```bash
curl -X POST http://localhost:3000/action/ \
  -H "Authorization: Bearer $(cat <instance-dir>/api-action-token)" \
  -H "Content-Type: application/json" \
  -d '{"schemaName":"player","actionName":"pause","parameters":{}}'
```

`schemaName` and `actionName` must be plain identifiers (letters, digits, `_`,
`.` and `-`), and `parameters`, when present, must be a JSON object. The
response is `401` without a valid token, `405` for other methods, `415` for a
non-JSON body, and `421` for an unrecognized `Host`.

### Docker Image

It is possible to use the [docker image](../../Dockerfile) to host TypeAgent
in a cloud environment such as
[Azure App Service](https://learn.microsoft.com/en-us/azure/app-service/quickstart-custom-container?tabs=dotnet&pivots=container-linux-vscode).
The production image runs as the non-root `typeagent` account, contains no
Azure CLI, and fetches one dedicated routing secret directly with Azure SDK
managed identity. It does not run `getKeys`, load the shared
`typeagent-config` secret, or create `config.local.yaml`.

Set `TYPEAGENT_API_CONFIG_VAULT` to the vault containing the dedicated
`typeagent-api-hosted-config` secret. The secret must contain only the hosted
profile below; static API keys and unrelated agent credentials are rejected.
Vault names must be Azure Key Vault resource names, and model endpoints must
use the default HTTPS port on an Azure OpenAI or Azure AI Services hostname
(`*.openai.azure.com`, `*.cognitiveservices.azure.com`, or
`*.services.ai.azure.com`). `embedding` is optional, but `gpt_6_luna` is
required:

```yaml
profile: hosted-azure-managed-identity-v1
modelProvider: azure
azureOpenAI:
  defaultAuth: identity
  maxConcurrency: 4
  maxTimeoutMs: 120000
  maxRetryAttempts: 3
  responseFormat: true
  deployments:
    gpt_6_luna:
      endpoints:
        - endpoint: https://example-eastus.openai.azure.com/openai/deployments/gpt-6-luna/chat/completions?api-version=2025-01-01-preview
          region: eastus
          mode: PAYG
    embedding:
      endpoints:
        - endpoint: https://example-eastus.openai.azure.com/openai/deployments/text-embedding-3-small/embeddings?api-version=2024-02-01
          region: eastus
          mode: PAYG
```

The container identity needs read access to that one secret and data-plane
access to the configured Azure OpenAI deployments. Use a dedicated vault when
possible; otherwise scope the role assignment to the secret resource rather
than granting access to the broad shared configuration vault. For a
user-assigned identity, set `TYPEAGENT_API_MANAGED_IDENTITY_CLIENT_ID`; do not
inject an Azure client secret or an Azure CLI cache.

The hosted API registers only `chat`, `greeting`, `list`, `settings`, and
`timer`. It does not advertise the broader desktop, browser, media, external
service, installed-agent, or MCP capabilities that require credentials or
models outside this least-privilege profile. This list is enforced separately
as a security policy ratchet, so editing the bundled hosted config alone cannot
broaden the production agent surface.

The image sets `TYPEAGENT_API_HOST=0.0.0.0` because the published port is the
point there and the container is the isolation boundary. Set
`TYPEAGENT_API_ALLOWED_ORIGINS` to the public origin the chat view is served
from so browser clients pass the Origin and Host gates, add any other hostname
the service is reached by (such as a platform health probe's) to
`TYPEAGENT_API_ALLOWED_HOSTS`, and set `TYPEAGENT_API_ACTION_TOKEN` if
`/action/` clients should reach the container.

Run the offline container smoke harness with:

```bash
node tools/scripts/testApiContainer.mjs
```

It builds the production and smoke targets, uses only local mock
configuration and model responses, verifies the runtime account and
permissions, and checks that missing required configuration exits before the
server listens.

### Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
