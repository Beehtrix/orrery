"""Read-only SQL Server MCP server using Windows (Kerberos) authentication through ODBC Driver 18.

The Kerberos ticket comes from the app's Windows sign-in (kinit); KRB5_CONFIG and KRB5CCNAME are inherited.
"""

import json
import os
import re

import pyodbc
from mcp.server.fastmcp import FastMCP

SERVER = os.environ.get("MSSQL_SERVER", "localhost")
DEFAULT_DB = os.environ.get("MSSQL_DATABASE", "master")
DRIVER = os.environ.get("MSSQL_ODBC_DRIVER", "ODBC Driver 18 for SQL Server")
READ_ONLY = os.environ.get("MSSQL_READONLY", "true").lower() != "false"
MAX_ROWS = int(os.environ.get("MSSQL_MAX_ROWS", "500"))
TIMEOUT = int(os.environ.get("MSSQL_TIMEOUT_SEC", "30"))

FORBIDDEN = re.compile(
    r"\b(insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|exec|execute|into|backup|restore|dbcc|shutdown|kill|bulk|openrowset|xp_cmdshell|sp_\w+)\b",
    re.IGNORECASE,
)

mcp = FastMCP("orrery-mssql-kerberos")


def _connect(database: str | None) -> pyodbc.Connection:
    conn = pyodbc.connect(
        f"DRIVER={{{DRIVER}}};SERVER={SERVER};DATABASE={database or DEFAULT_DB};"
        "Trusted_Connection=yes;Encrypt=yes;TrustServerCertificate=yes;",
        timeout=20,
        autocommit=False,
    )
    conn.timeout = TIMEOUT
    return conn


def _check(sql: str) -> str | None:
    stripped = re.sub(r"--[^\n]*|/\*.*?\*/|'(?:[^']|'')*'", " ", sql, flags=re.DOTALL).strip().rstrip(";")
    if ";" in stripped:
        return "Only a single statement is allowed."
    if not re.match(r"^(select|with)\b", stripped, re.IGNORECASE):
        return "Only SELECT/WITH queries are allowed on a read-only server."
    bad = FORBIDDEN.search(stripped)
    return f'Keyword "{bad.group(1)}" is not allowed on a read-only server.' if bad else None


def _run(sql: str, database: str | None = None, params: tuple = ()) -> str:
    conn = _connect(database)
    try:
        cursor = conn.cursor()
        cursor.execute(sql, params)
        columns = [c[0] for c in cursor.description] if cursor.description else []
        rows = [list(r) for r in cursor.fetchmany(MAX_ROWS + 1)] if columns else []
        # Read-only servers never keep changes, even if the guard missed something.
        conn.rollback() if READ_ONLY else conn.commit()
        return json.dumps(
            {"columns": columns, "rows": rows[:MAX_ROWS], "rowCount": len(rows[:MAX_ROWS]), "truncated": len(rows) > MAX_ROWS},
            default=str,
        )
    finally:
        conn.close()


@mcp.tool()
def list_databases() -> str:
    """List the user databases on the SQL Server instance."""
    return _run("SELECT name FROM sys.databases WHERE database_id > 4 ORDER BY name")


@mcp.tool()
def list_tables(database: str | None = None, schema: str | None = None) -> str:
    """List tables of a database, optionally filtered by schema."""
    return _run(
        "SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA.TABLES "
        "WHERE (? IS NULL OR TABLE_SCHEMA = ?) ORDER BY TABLE_SCHEMA, TABLE_NAME",
        database,
        (schema, schema),
    )


@mcp.tool()
def describe_table(table: str, schema: str = "dbo", database: str | None = None) -> str:
    """Column names and types of a table."""
    return _run(
        "SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS "
        "WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
        database,
        (schema, table),
    )


@mcp.tool()
def query(sql: str, database: str | None = None) -> str:
    """Run a T-SQL query and return columns and rows as JSON. Read-only servers allow a single SELECT/WITH statement."""
    if READ_ONLY:
        problem = _check(sql)
        if problem:
            return f"Error: {problem}"
    return _run(sql, database)


if __name__ == "__main__":
    mcp.run()
