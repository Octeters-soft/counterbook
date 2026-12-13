# input-range-safety Specification

## Purpose

TBD - created by archiving change harden-access-and-api-surface. Update Purpose after archive.

## Requirements

### Requirement: Integer amounts fit a signed 64-bit integer

`bigintAmount()` SHALL accept only integers from -9223372036854775807 to 9223372036854775807, given as a `bigint` or an integer string. A value outside that range MUST fail validation with 400 `VALIDATION_FAILED`, and the issue path MUST name the field. Every service input that is an amount or quantity in integer minor units MUST use `bigintAmount()`, not a local regex or a bare `z.bigint()`.

#### Scenario: Oversized journal line

- **WHEN** `POST /accounting/journals` has a line with `debit: '99999999999999999999999999999'`
- **THEN** the response is 400 `VALIDATION_FAILED`
- **AND** an issue's path points at that line's `debit`
- **AND** no journal is created

#### Scenario: Largest allowed value

- **WHEN** an amount of `9223372036854775807` is validated by `bigintAmount()`
- **THEN** it is accepted

### Requirement: Decimal inputs fit their column

Core SHALL provide a decimal-string schema bounded by a precision and scale. Each service input stored in a `numeric(p, s)` column MUST use that schema with the column's precision and scale. A value with more integer digits than `p - s`, or more fraction digits than `s`, MUST fail with 400 `VALIDATION_FAILED`.

#### Scenario: Too many integer digits

- **WHEN** a decimal stored in `numeric(20, 6)` is sent as `'123456789012345.5'` (15 integer digits)
- **THEN** the response is 400 `VALIDATION_FAILED`

### Requirement: Out-of-range database errors are client errors

When Postgres rejects a statement with SQLSTATE `22003`, `22008` or `22001`, core SHALL turn it into the error `VALUE_OUT_OF_RANGE` with HTTP status 422. The error's params MUST NOT contain any value from the statement. Such a call MUST NOT answer 500 `INTERNAL`.

#### Scenario: Overflow that passed validation

- **WHEN** a service writes a sum that exceeds a `bigint` column although each input was in range
- **THEN** the response is 422 `VALUE_OUT_OF_RANGE`
- **AND** the transaction is rolled back

### Requirement: Logs and stored errors carry no query parameters

When core logs an unhandled error from the HTTP handler or the outbox, or stores one as an outbox delivery's last error, the text SHALL NOT contain the query's bound parameters or Postgres `detail`. It MAY contain the SQL text, the SQLSTATE, the Postgres message, table, column and constraint names, and the stack frames.

#### Scenario: Failed insert with personal data

- **WHEN** an insert whose parameters include an email address fails unexpectedly inside an HTTP call
- **THEN** the logged error contains the SQL text and the SQLSTATE
- **AND** it does not contain the email address or any other bound parameter

#### Scenario: Failed async delivery

- **WHEN** an async listener fails with a database error
- **THEN** the stored last error and the warning log contain no bound parameters
