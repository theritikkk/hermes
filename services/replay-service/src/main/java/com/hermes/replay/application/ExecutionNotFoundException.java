package com.hermes.replay.application;

/** The execution does not exist, or belongs to another tenant. Callers must not learn which. */
public class ExecutionNotFoundException extends RuntimeException {

    public ExecutionNotFoundException(String executionId) {
        super("Execution not found: " + executionId);
    }
}
