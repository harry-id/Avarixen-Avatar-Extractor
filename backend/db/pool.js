"use strict";

// MySQL connection pool factory. mysql2 is required lazily so stateless runs
// and unit tests that never touch a database do not open a pool.

function createPool(dbConfig) {
    if (!dbConfig || !dbConfig.configured) {
        throw new Error("Database is not configured (DB_HOST, DB_NAME, DB_USER are required)");
    }

    const mysql = require("mysql2/promise");
    const options = {
        host: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        password: dbConfig.password,
        database: dbConfig.database,
        waitForConnections: true,
        connectionLimit: dbConfig.poolSize || 5,
        queueLimit: 0,
        timezone: "Z"
    };

    if (dbConfig.ssl) {
        options.ssl = { rejectUnauthorized: true };
    }

    return mysql.createPool(options);
}

module.exports = { createPool };
