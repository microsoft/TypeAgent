# telemetry

Telemetry provider package for the TypeAgent project.

## Database logging

MongoDB is the only supported database logging backend. Set
`storage.database.mongoDbConnectionString` in `ts/config.local.yaml` or set
`MONGODB_CONNECTION_STRING` to enable it. The dispatcher writes diagnostics to
`telemetrydb.dispatcherlogs` and its prompt logger writes model requests to
`telemetrydb.promptLogs`. The dispatcher command `@config log db off` controls
only dispatcher diagnostics, not the prompt logger.

The former Cosmos DB settings (`storage.database.cosmosDbConnectionString`
and `COSMOSDB_CONNECTION_STRING`) no longer enable logging and can be removed
from local configuration and deployment settings. If both databases were
configured, only MongoDB is used now. Debug logging and OpenTelemetry can
still run without a database.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft
trademarks or logos is subject to and must follow
[Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks/usage/general).
Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship.
Any use of third-party trademarks or logos are subject to those third-party's policies.
