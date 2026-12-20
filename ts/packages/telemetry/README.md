# telemetry

Telemetry provider package for the TypeAgent project.

## Database logging

TypeAgent no longer uploads dispatcher diagnostics or LLM prompts to Cosmos DB
or MongoDB. Remove `storage.database` and its legacy environment settings
(`COSMOSDB_CONNECTION_STRING` and `MONGODB_CONNECTION_STRING`) from runtime
configuration. The `@config log db` command has been removed. Debug logging
and OpenTelemetry are unchanged.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
