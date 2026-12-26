# Contributing

1. Pick an open issue, or open one to agree on the idea first.
2. Fork the repo and make a branch.
3. Add a test that fails without your change.
4. Run the same checks as CI:

   ```bash
   npm run lint && npm run typecheck && npm test && npm run build
   ```

5. Open a pull request that says what changed and why.

## Please keep to these

- This service reads the contract and never sends to it. Don't add a key that can move money.
- Never tell someone they can or can't open a vault. Only the contract decides that.
- Never email someone who hasn't said yes, beyond the one invitation.
- Seal private text with `secrets.seal()`, and never log it.
- Use the signed-in address from the session, never one from the request.
- Use `bigint` in code and `numeric` in the database for money.
- Add a new file to `migrations/` to change the database. Don't edit an old one.
- Never commit a secret key, a password or a `.env` file.
