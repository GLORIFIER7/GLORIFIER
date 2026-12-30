from app.policy import evaluate_task


def test_sensitive_actions_are_denied_by_default():
    for action in (
        "financial",
        "wallet_signing",
        "minting",
        "destructive",
        "production_write",
    ):
        decision = evaluate_task(require_approval=False, action_class=action)
        assert not decision.allowed
        assert decision.requires_human_approval


def test_unknown_actions_are_denied():
    assert not evaluate_task(require_approval=False, action_class="unknown").allowed


def test_approval_is_preserved():
    decision = evaluate_task(require_approval=True)
    assert decision.allowed and decision.requires_human_approval


def test_malformed_authority_flags_and_action_classes_are_denied():
    for flag in (None, 0, 1, "false", "true", [], {}):
        decision = evaluate_task(require_approval=flag, action_class="read_only")
        assert not decision.allowed and decision.requires_human_approval
    for action in (None, 0, [], {}):
        decision = evaluate_task(require_approval=False, action_class=action)
        assert not decision.allowed and decision.requires_human_approval
