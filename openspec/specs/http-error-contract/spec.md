# http-error-contract Specification

## Purpose

TBD - created by archiving change harden-access-and-api-surface. Update Purpose after archive.

## Requirements

### Requirement: Error bodies have a readable message and a translation key

Every error response SHALL be a JSON object `{ code, message, i18nKey, params }`:

- `code` is the UPPER_SNAKE_CASE error code.
- `message` is an English sentence that a developer can read without a lookup.
- `i18nKey` is `errors.<code>`.
- `params` is the error's parameters.

`message` MUST be rendered only from the error's declared params. `defineError` MUST accept a `message`, given as a template string with `{param}` placeholders or as a function of the params. When none is given, the message MUST default to the code in sentence case. Every error defined in this repository MUST declare a message.

#### Scenario: Forbidden

- **WHEN** a member without the permission calls `POST /accounting/accounts/list`
- **THEN** the body's `code` is `FORBIDDEN` and its `i18nKey` is `errors.FORBIDDEN`
- **AND** its `message` is an English sentence that names the missing permission
- **AND** the message does not start with `errors.`

#### Scenario: Every repository error has a message

- **WHEN** the errors defined by every package and example are inspected
- **THEN** each has an explicit message

#### Scenario: Plugin error without a message

- **WHEN** a third-party plugin calls `defineError('WIDGET_JAMMED', { status: 409 })`
- **THEN** it compiles, and the error's message is `Widget jammed`

### Requirement: The client exposes the same fields

The typed client's `ApiError` SHALL expose `code`, `status`, `params`, `i18nKey`, and `message` as sent by the server. For errors raised by the client itself, such as invalid input or a body that is not JSON, `i18nKey` MUST be `errors.<code>`.

#### Scenario: Client error

- **WHEN** a client call is refused with 403
- **THEN** the thrown `ApiError` has `code: 'FORBIDDEN'`, `i18nKey: 'errors.FORBIDDEN'` and the server's English `message`

### Requirement: A wrong method is 405

When a request path matches a route but no route for that path has the request's method, the HTTP handler SHALL answer 405 with code `METHOD_NOT_ALLOWED`. The response MUST include an `Allow` header listing the methods the path supports. This check MUST happen before the caller is authenticated, as for 404. A path that matches no route MUST still answer 404.

#### Scenario: PUT on a POST route

- **WHEN** a client sends `PUT /accounting/journals`
- **THEN** the response is 405 `METHOD_NOT_ALLOWED`
- **AND** its `Allow` header is `POST`

#### Scenario: Path with two methods

- **WHEN** a client sends `DELETE /accounting/accounts`, which has GET and POST routes
- **THEN** the response is 405 and `Allow` lists `GET` and `POST`

#### Scenario: Unknown path

- **WHEN** a client sends `POST /accounting/nothing-here`
- **THEN** the response is 404 `NOT_FOUND`
