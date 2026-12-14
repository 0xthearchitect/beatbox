//! Environments through the daemon's door, on mocks: a network, a machine on
//! its cable, and a Server on the machine.

mod support;

use std::thread;
use std::time::{Duration, Instant};

use beatbox_api::Api;
use beatbox_engine::MockSandbox;
use beatbox_server::ServerSandbox;
use serde_json::{Value, json};
use support::{Room, call, data, reason_code};

fn open(room: &Room) -> Api {
    let mut parts = support::parts(room.path());
    let mut host = MockSandbox::spec();
    host.capabilities.push("network.interfaces".into());
    parts.types = vec![host, ServerSandbox::spec()];
    Api::open(parts)
}

fn make(api: &Api, kind: &str, name: &str, settings: Value, uses: Value) -> String {
    let made = data(call(
        api,
        "sandbox.create",
        json!({"type": kind, "name": name, "cpu": 0, "memory": 0, "settings": settings, "uses": uses}),
    ));
    made["id"].as_str().unwrap().to_owned()
}

/// A lab network with a machine and a Server, as small as it gets.
fn lan(api: &Api) -> (String, String, String) {
    let net = make(api, "mock", "lan", json!({}), json!({}));
    let pc = make(
        api,
        "mock",
        "office",
        json!({"network": {"sandbox": net}}),
        json!({}),
    );
    let srv = make(api, "server", "srv", json!({}), json!({"host": pc}));
    (net, pc, srv)
}

fn lifecycle(api: &Api, id: &str) -> String {
    data(call(api, "sandbox.view", json!({"id": id})))["state"]["lifecycle"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn environment(api: &Api, id: &str) -> Value {
    data(call(api, "environment.list", json!({})))
        .as_array()
        .unwrap()
        .iter()
        .find(|env| env["id"] == id)
        .cloned()
        .unwrap()
}

/// The conductor works on a thread; this waits for it to be done.
fn settled(api: &Api, id: &str) -> Value {
    let since = Instant::now();
    loop {
        let env = environment(api, id);
        if env["busy"] == "" {
            return env;
        }
        assert!(
            since.elapsed() < Duration::from_secs(5),
            "still {}",
            env["busy"]
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn until(what: &str, done: impl Fn() -> bool) {
    let since = Instant::now();
    while !done() {
        assert!(since.elapsed() < Duration::from_secs(5), "never: {what}");
        thread::sleep(Duration::from_millis(20));
    }
}

fn names(env: &Value) -> Vec<&str> {
    env["parts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["name"].as_str().unwrap())
        .collect()
}

#[test]
fn an_environment_holds_its_parts_drivers_first_and_only_once() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);

    let alone = call(
        &api,
        "environment.create",
        json!({"name": "x", "parts": [pc]}),
    );
    assert_eq!(reason_code(&alone), "environment.driver_missing");
    assert_eq!(alone.error.unwrap().reason.unwrap().values["driver"], "lan");

    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [srv, pc, net]}),
    ));
    assert_eq!(names(&env), ["lan", "office", "srv"]);
    assert_eq!(env["parts"][1]["drivenBy"], json!([net]));

    let twice = call(
        &api,
        "environment.create",
        json!({"name": "y", "parts": [net]}),
    );
    assert_eq!(reason_code(&twice), "environment.taken");
}

#[test]
fn it_starts_in_order_and_stops_the_other_way() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();

    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    ));
    let started = settled(&api, id);
    for part in [&net, &pc, &srv] {
        assert_eq!(lifecycle(&api, part), "running");
    }
    assert_eq!(
        started["lately"][0]["reason"]["code"],
        "environment.line.started"
    );

    data(call(
        &api,
        "environment.stop",
        json!({"id": id, "part": null, "switch_off": null}),
    ));
    let stopped = settled(&api, id);
    for part in [&net, &pc, &srv] {
        assert_eq!(lifecycle(&api, part), "stopped");
    }
    // Stopped in order, so nothing stopped "with" anything.
    assert_eq!(
        stopped["lately"][0]["reason"]["code"],
        "environment.line.stopped"
    );
    assert!(
        stopped["parts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["note"].is_null())
    );

    // A daemon that comes back still says what happened.
    drop(api);
    let api = open(&room);
    let back = environment(&api, id);
    assert_eq!(back["lately"], stopped["lately"]);
}

#[test]
fn leaving_a_machine_off_leaves_its_server_off() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();
    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": [pc]}),
    ));
    settled(&api, id);
    assert_eq!(lifecycle(&api, &net), "running");
    assert_eq!(lifecycle(&api, &pc), "created");
    assert_eq!(lifecycle(&api, &srv), "created");
}

#[test]
fn a_part_cannot_start_before_what_drives_it() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let refused = call(
        &api,
        "sandbox.transition",
        json!({"id": pc, "transition": "start"}),
    );
    assert_eq!(reason_code(&refused), "environment.driver_off");
    assert_eq!(
        refused.error.unwrap().reason.unwrap().values["driver"],
        "lan"
    );
}

#[test]
fn what_a_stopped_part_drives_stops_with_it_and_says_so() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();
    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    ));
    settled(&api, id);

    data(call(
        &api,
        "sandbox.transition",
        json!({"id": pc, "transition": "stop"}),
    ));
    until("srv stops with office", || {
        lifecycle(&api, &srv) == "stopped"
    });
    let env = environment(&api, id);
    assert_eq!(lifecycle(&api, &net), "running");
    let srv_part = &env["parts"][2];
    assert_eq!(srv_part["note"]["code"], "environment.stopped_with");
    assert_eq!(srv_part["note"]["values"]["driver"], "office");
}

#[test]
fn a_deleted_part_leaves_and_that_is_said() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();
    data(call(
        &api,
        "sandbox.transition",
        json!({"id": srv, "transition": "destroy"}),
    ));
    let env = environment(&api, id);
    assert_eq!(names(&env), ["lan", "office"]);
    assert_eq!(env["lately"][0]["reason"]["code"], "environment.line.gone");

    // Kept in the file, so a daemon that comes back has the same.
    let kept: Value =
        serde_json::from_slice(&std::fs::read(room.join("environments.json")).unwrap()).unwrap();
    assert_eq!(kept[0]["parts"], json!([net, pc]));
}

#[test]
fn a_part_that_will_not_start_stops_the_start_there_and_says_why() {
    let room = Room::new("environments");
    let api = open(&room);
    let net = make(&api, "mock", "lan", json!({}), json!({}));
    let pc = make(
        &api,
        "mock",
        "office",
        json!({"network": {"sandbox": net}, "refuse": ["start"]}),
        json!({}),
    );
    let srv = make(&api, "server", "srv", json!({}), json!({"host": pc}));
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();
    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    ));
    let env = settled(&api, id);
    // What already turns keeps turning; nothing after the failure was tried.
    assert_eq!(lifecycle(&api, &net), "running");
    assert_eq!(lifecycle(&api, &srv), "created");
    assert_eq!(env["parts"][1]["note"]["code"], "engine.mock_refused");
    assert!(env["parts"][2]["note"].is_null());
    assert_eq!(
        env["lately"][0]["reason"]["code"],
        "environment.line.failed"
    );
}

fn read(api: &Api, id: &str, path: &str) -> Value {
    data(call(
        api,
        "sandbox.act",
        json!({"id": id, "capability": "filesystem.read", "arguments": {"path": path}}),
    ))["data"]["content"]
        .clone()
}

fn write(api: &Api, id: &str, path: &str, content: &str) {
    data(call(
        api,
        "sandbox.act",
        json!({"id": id, "capability": "filesystem.write", "arguments": {"path": path, "content": content}}),
    ));
}

#[test]
fn a_point_takes_what_is_on_and_going_back_brings_it_back() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();

    // Nothing on, nothing to keep.
    let off = call(
        &api,
        "environment.point.save",
        json!({"id": id, "name": "x", "leave_out": []}),
    );
    assert_eq!(reason_code(&off), "environment.point.nothing_on");

    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    ));
    settled(&api, id);
    write(&api, &pc, "/data", "before");
    data(call(
        &api,
        "environment.point.save",
        json!({"id": id, "name": "Before the test", "leave_out": []}),
    ));
    let saved = settled(&api, id);
    let point = &saved["points"][0];
    assert_eq!(point["name"], "Before the test");
    assert_eq!(point["parts"], json!(["lan", "office", "srv"]));
    assert!(
        saved["steps"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["state"] == "done")
    );
    assert_eq!(
        saved["lately"][0]["reason"]["code"],
        "environment.line.saved"
    );

    write(&api, &pc, "/data", "after");
    data(call(
        &api,
        "environment.stop",
        json!({"id": id, "part": null, "switch_off": null}),
    ));
    let stopped = settled(&api, id);
    // The mocks are machines to it: each is put back, which starts it, and
    // only srv is left to start.
    let back: Vec<&Value> = stopped["points"][0]["back"]
        .as_array()
        .unwrap()
        .iter()
        .collect();
    let codes: Vec<&str> = back.iter().map(|r| r["code"].as_str().unwrap()).collect();
    assert_eq!(
        codes,
        [
            "environment.step.back_machine",
            "environment.step.back_machine",
            "environment.step.start"
        ]
    );
    assert_eq!(back[2]["values"]["names"], "srv");
    data(call(
        &api,
        "environment.point.restore",
        json!({"id": id, "point": point["id"]}),
    ));
    let back = settled(&api, id);
    assert_eq!(
        back["lately"][0]["reason"]["code"],
        "environment.line.went_back"
    );
    for part in [&net, &pc, &srv] {
        assert_eq!(lifecycle(&api, part), "running");
    }
    assert_eq!(read(&api, &pc, "/data"), "before");

    let forgot = data(call(
        &api,
        "environment.point.remove",
        json!({"id": id, "point": point["id"]}),
    ));
    assert_eq!(forgot["points"], json!([]));
}

#[test]
fn a_limit_refuses_a_start_that_does_not_fit_and_names_what_to_leave_off() {
    let room = Room::new("environments");
    let api = open(&room);
    let net = make(&api, "mock", "lan", json!({}), json!({}));
    let sized = |name: &str, memory: u64| {
        data(call(
            &api,
            "sandbox.create",
            json!({"type": "mock", "name": name, "cpu": 1, "memory": memory,
                   "settings": {"network": {"sandbox": net}}, "uses": {}}),
        ))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let sales = sized("sales", 4096);
    let office = sized("office", 3072);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "Shop", "parts": [net, sales, office]}),
    ));
    let id = env["id"].as_str().unwrap();

    let set = data(call(
        &api,
        "environment.limits",
        json!({"id": id, "memory": 6144, "cpu": null, "storage": null}),
    ));
    assert_eq!(set["limits"]["memory"], 6144.0);
    assert!(set["limits"]["cpu"].is_null());

    let refused = call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    );
    assert_eq!(reason_code(&refused), "environment.over_memory");
    let env = environment(&api, id);
    let marked: Vec<&Value> = env["parts"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["note"]["code"] == "environment.note.no_fit")
        .collect();
    assert_eq!(marked.len(), 1);
    assert_eq!(marked[0]["name"], "sales");
    assert_eq!(lifecycle(&api, &office), "created");

    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": [sales]}),
    ));
    settled(&api, id);
    assert_eq!(lifecycle(&api, &office), "running");
    assert_eq!(lifecycle(&api, &sales), "created");

    // Started from its own page, sales is held to the same ceiling.
    let alone = call(
        &api,
        "sandbox.transition",
        json!({"id": sales, "transition": "start"}),
    );
    assert_eq!(reason_code(&alone), "environment.over_memory");
    assert_eq!(lifecycle(&api, &sales), "created");

    // A machine already on joins with what it uses: 3 + 4 GB is over 6.
    let other = sized("other", 4096);
    data(call(
        &api,
        "sandbox.transition",
        json!({"id": other, "transition": "start"}),
    ));
    let joined = call(
        &api,
        "environment.parts",
        json!({"id": id, "parts": [net, sales, office, other]}),
    );
    assert_eq!(reason_code(&joined), "environment.over_memory");
    assert_eq!(environment(&api, id)["parts"].as_array().unwrap().len(), 3);
    // Off, it joins: the ceiling is asked again when it starts.
    data(call(
        &api,
        "sandbox.transition",
        json!({"id": other, "transition": "stop"}),
    ));
    data(call(
        &api,
        "environment.parts",
        json!({"id": id, "parts": [net, sales, office, other]}),
    ));

    // 3 GB run now: a 2 GB limit is refused, none at all is taken.
    let lower = call(
        &api,
        "environment.limits",
        json!({"id": id, "memory": 2048, "cpu": null, "storage": null}),
    );
    assert_eq!(reason_code(&lower), "environment.over_memory");
    let off = data(call(
        &api,
        "environment.limits",
        json!({"id": id, "memory": null, "cpu": null, "storage": null}),
    ));
    assert!(off["limits"]["memory"].is_null());
    assert!(off["parts"][1]["note"].is_null());
}

#[test]
fn a_test_saves_a_point_runs_its_steps_and_keeps_what_it_saw() {
    let room = Room::new("environments");
    let api = open(&room);
    let (net, pc, srv) = lan(&api);
    let env = data(call(
        &api,
        "environment.create",
        json!({"name": "filial", "parts": [net, pc, srv]}),
    ));
    let id = env["id"].as_str().unwrap();

    // Nothing to do, nothing kept; a part from elsewhere, refused.
    let empty = call(
        &api,
        "environment.test.save",
        json!({"id": id, "test": {"name": "x", "steps": []}}),
    );
    assert_eq!(reason_code(&empty), "environment.test.no_steps");
    let elsewhere = call(
        &api,
        "environment.test.save",
        json!({"id": id, "test": {"name": "x", "steps": [{"kind": "off", "part": "nope"}]}}),
    );
    assert_eq!(reason_code(&elsewhere), "environment.test.gone");

    let saved = data(call(
        &api,
        "environment.test.save",
        json!({"id": id, "test": {
            "name": "Quiet", "point_first": true,
            "steps": [{"kind": "keep", "seconds": 2}],
            "stop_if": [{"kind": "memory", "percent": 90}],
        }}),
    ));
    let test = saved["tests"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(saved["tests"][0]["steps"][0]["kind"], "keep");

    // Off, there is nothing to test.
    let off = call(
        &api,
        "environment.test.run",
        json!({"id": id, "test": test}),
    );
    assert_eq!(reason_code(&off), "environment.test.nothing_on");

    data(call(
        &api,
        "environment.start",
        json!({"id": id, "leave_off": []}),
    ));
    settled(&api, id);
    data(call(
        &api,
        "environment.test.run",
        json!({"id": id, "test": test}),
    ));
    let since = Instant::now();
    let done = loop {
        let env = environment(&api, id);
        if env["busy"] == "" && env["tests"][0]["last"]["state"] != "running" {
            break env;
        }
        assert!(since.elapsed() < Duration::from_secs(20), "{env}");
        thread::sleep(Duration::from_millis(100));
    };
    let last = &done["tests"][0]["last"];
    assert_eq!(last["state"], "held", "{last}");
    assert_eq!(last["found"]["code"], "environment.test.found.held");
    assert_eq!(last["samples"].as_array().unwrap().len(), 2, "{last}");
    assert!(
        last["steps"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["state"] == "done")
    );
    // The point it saved first, named after it.
    assert_eq!(done["points"][0]["name"], "Quiet");
    assert_eq!(last["point"], done["points"][0]["id"]);
    assert_eq!(
        done["lately"][0]["reason"]["code"],
        "environment.line.test_held"
    );
    // What the Environment was set to is kept with the run.
    assert_eq!(last["config"]["part|srv|on"], true, "{last}");

    // A service that never answers: judged at the end, and failed.
    let asked = data(call(
        &api,
        "environment.test.save",
        json!({"id": id, "test": {
            "name": "Site up",
            "steps": [{"kind": "keep", "seconds": 1}],
            "should": [{"kind": "up", "service": format!("{srv}/site")}],
        }}),
    ));
    assert_eq!(asked["tests"][1]["should"][0]["kind"], "up");
    // Both, one after the other.
    data(call(&api, "environment.test.run_all", json!({"id": id})));
    let since = Instant::now();
    let done = loop {
        let env = environment(&api, id);
        if env["busy"] == ""
            && env["tests"][1]["runs"]
                .as_array()
                .is_some_and(|r| !r.is_empty())
        {
            break env;
        }
        assert!(since.elapsed() < Duration::from_secs(30), "{env}");
        thread::sleep(Duration::from_millis(100));
    };
    assert_eq!(
        done["tests"][0]["runs"].as_array().unwrap().len(),
        2,
        "{done}"
    );
    // Quiet ran twice and kept one point, the new one: a point per run would
    // fill the disk with every machine's memory.
    let quiet: Vec<_> = done["points"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["name"] == "Quiet")
        .collect();
    assert_eq!(quiet.len(), 1, "{done}");
    assert_eq!(quiet[0]["id"], done["tests"][0]["last"]["point"]);
    let judged = &done["tests"][1]["last"];
    assert_eq!(judged["verdict"], "fail", "{judged}");
    assert_eq!(judged["checks"][0]["pass"], false);
    assert_eq!(done["tests"][1]["runs"][0]["checks"], 1);
    let runs = data(call(
        &api,
        "environment.test.runs",
        json!({"id": id, "test": test}),
    ));
    assert_eq!(runs.as_array().unwrap().len(), 2);
    let now = data(call(&api, "environment.test.config", json!({"id": id})));
    assert_eq!(now["values"]["part|srv|on"], true, "{now}");

    let gone = data(call(
        &api,
        "environment.test.remove",
        json!({"id": id, "test": test}),
    ));
    assert_eq!(gone["tests"].as_array().unwrap().len(), 1);
}
