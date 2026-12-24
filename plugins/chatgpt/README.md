# ChatGPT directory package

The listing of the hosted server (`https://mcp.testingbot.com/mcp`, OAuth) in the ChatGPT directory. For coding agents that run the server locally with an API key, use [`plugins/testingbot`](../testingbot) instead.

```sh
npm run chatgpt:build                 # check, then write releases/testingbot-chatgpt-<version>.zip
npm run chatgpt:build -- --submit     # also fail if the demo video URL is missing
```

Upload the ZIP at https://platform.openai.com/plugins. The steps, the review cases' results and the reasons behind the choices here are in [`docs/mcp/directory-listing.md`](../../docs/mcp/directory-listing.md).

Never put reviewer credentials in this folder. They are typed into OpenAI's dashboard.
