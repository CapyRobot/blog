---
title: Structuring a C++ Application - A checked service locator
id: a-checked-service-locator
date: 2026-12-06
tags:
 - C++
 - keel
enable_comments: true
description: Why a service locator with checked dependencies loses most of what made it an anti-pattern.
---

1. {% post_link keel_1 %}
2. {% post_link keel_2 %}
3. ► {% post_title %}
4. `... WIP ...`

*Updated 2026-12-12: this post was written before keel 0.3. I kept the older discussion for completeness since it is still relevant for other implementations of the same pattern, and added notes about the newer design.*

---

## Isn't this design a service locator?

In case you skipped the previous posts, I built [keel](https://github.com/mcreduardo/keel), a library for application composition with type-checked dependencies.

An application is made of *components*: coarse objects that live as long as the application, own a resource or hide a decision, and have a lifecycle. One place, the *composition root*, lists them and owns them.

**Up to version 0.2 when this post was written**, if you looked over the implementation code only, there was one obvious red flag. keel works differently today, and I'll get to why at the end. But this was the design for a while, I still think it was a reasonable one, and the question deserves an answer on its own terms.

```cpp
// myapp.cpp, keel 0.2 (the earlier design)

void Logger::init() {
    config_ = &getComponent<Config>();
}

void Exporter::init() {
    logger_ = &getComponent<Logger>();
    ...
}
```

**Isn't this a service locator?**

Yes! `getComponent<T>()` looked up a component at runtime, by type, from a registry the application owned. That's a service locator. Now let's take the objection seriously.

### The case against, stated fairly

Mark Seemann's [Service Locator is an Anti-Pattern](https://blog.ploeh.dk/2010/02/03/ServiceLocatorisanAnti-Pattern/) is the classic statement. His point is that a service locator "hides a class' dependencies, causing run-time errors instead of compile-time errors". You can't tell from a class's API what it needs. You find out when a lookup fails in production. And since the dependencies aren't part of the API, it's unclear when a change to them is a breaking change. In a later post he sharpens it: [Service Locator violates encapsulation](https://blog.ploeh.dk/2015/10/26/service-locator-violates-encapsulation/), "because it hides the preconditions for correct use." The class lies about what it needs.

His answer is constructor injection, wired in one place, by hand if possible. He calls that [Pure DI](https://blog.ploeh.dk/2014/06/10/pure-di/): "Dependency Injection without a DI Container." The longer version is in the book he wrote with Steven van Deursen, [*Dependency Injection: Principles, Practices, and Patterns*](https://www.manning.com/books/dependency-injection-principles-practices-patterns). I agree with most of it.

It's worth remembering where the vocabulary comes from, though. Martin Fowler's 2004 article [Inversion of Control Containers and the Dependency Injection pattern](https://martinfowler.com/articles/injection.html) named both patterns and compared them. He preferred constructor injection too, but his conclusion was more relaxed: "The choice between them is less important than the principle of separating configuration from use."

### What a checked locator removes

For a locator whose dependencies are declared as types:

- **"Hidden dependencies."** Dependencies are declared on the class line. `Exporter`'s header says exactly what it uses, and you don't open the `.cpp` to find out.
- **"Runtime failure on a missing dependency."** A lookup of a type the class didn't declare doesn't compile. A declared dependency that the application doesn't compose doesn't compile either: `MissingDependency<Aggregator, WorkerPool>`. A missing dependency can't surprise you in production.
- **"Silent breaking changes."** Adding a dependency is a change to the class line. It shows up in the diff, and if a composition doesn't have it, that composition stops compiling.
- **"Lying about preconditions."** The precondition is "these components exist and are initialized". The type says which ones, and the framework guarantees the rest.

In other words, what made the service locator an anti-pattern was that the dependencies were hidden and unchecked. **We made them declared and checked, most of the argument goes away.**

### What remains

Two things were real.

The dependency wasn't in the constructor. You couldn't construct an `Exporter` by hand, pass it fakes, and call it, the way you would with a class that takes `Exporter(Aggregator&, Logger&)`. You tested it by composing a smaller application with fakes in it. That's checked like any composition, but it's a different setup.

Two-phase initialization. Between construction and `init()`, an object existed but wasn't usable. The composition root owned that window, and no code outside it ever saw a half-built component, but the window existed. If a component tried to get a dependency during construction, it failed at **runtime**; loudly and clearly.

That was the real trade-off. I accepted it for components, and only for components. Inside a component, I use constructor injection all the time.

### Why not constructor injection for components?

Because lifecycle is more than construction. Constructor injection orders construction. The order of `start()`, of `stop()`, of `deinit()`, and what happens when the fifth `init()` throws: none of that is in a constructor signature. You'd write it by hand, and you're back to the beginning of this series.

And something still has to call the constructors in the right order. With a handful of components, that's a few lines in `main()`, and it's fine. Beyond that, you write the order by hand and keep it right forever, or you use a container or framework that derives it. A container is where the magic comes back: bindings, scopes, a separate configuration language for the graph.

### What keel does now

keel 0.3 went one step further. This objection wasn't the reason; two-phase initialization was. The split between the constructor and `init()` came from the pattern keel grew out of, where nothing could be wired until everything existed. keel knows the graph at compile time and constructs in dependency order, so a component's dependencies already exist when its constructor runs. So the constructor became the initialization, and the destructor the deinit. And once the dependencies exist in the constructor, there's no reason to look them up from a base class. They can be passed in.

```cpp
// keel 0.3
class Exporter {
public:
    using dependencies = keel::uses<Aggregator, Logger>;

    explicit Exporter(dependencies d)
        : aggregator_(d.get<Aggregator>()), logger_(d.get<Logger>()) {}

private:
    Aggregator& aggregator_;
    Logger& logger_;
};
```

Why the declaration as the parameter, and not `Exporter(Aggregator&, Logger&)`? C++20 can't read a constructor's exact signature. A check with `std::is_constructible` lets a by-value parameter through, a silent copy of a component. With the declaration as the only parameter, keel checks the constructor exactly, the list is written once, and `d.get<T>()` of an undeclared `T` still doesn't compile. Yes, `d` is still a lookup by type, but in a value that holds exactly what the class declared.

The class has no keel base class, and a test constructs it directly, with no application around it: `Exporter exporter({aggregator, logger});`. Both costs from "What remains" are gone. The price is one keel type in the constructor's signature.

The rest of this post still holds. The declaration, the checks and the lifecycle derived from the graph are the same; only where the dependencies arrive changed. Constructor injection didn't replace the framework. The framework now does the constructor injection.

### Where this sits

C++ has prior art in this space, so let me try to place keel among it honestly. A short comparison, by what each one does about the problem in this post.

> Sketched from docs and public APIs. If I’ve misrepresented one of these, tell me.

| | Dependencies declared | Wiring mistakes found | Lifetimes owned by | Init and shutdown order |
|---|---|---|---|---|
| Hand-wired `main()` (Pure DI) | Constructor signatures. | Types at compile time; order never. | `main()`. | By hand, the order of the lines. |
| [Fruit](https://github.com/google/fruit) | Constructor signatures, plus bindings. | Mostly at compile time; a few when the injector is created. | the injector. | Construction follows the graph; no start or stop. |
| [Boost.DI](https://github.com/boost-ext/di) | Constructor signatures, plus bindings. | At compile time. | the injector or the caller, by scope. | Construction follows the graph; no start or stop. |
| [Chromium `KeyedService`](https://chromium.googlesource.com/chromium/src/+/HEAD/components/keyed_service/README.md) | `DependsOn()` in each factory. | At runtime; a missing `DependsOn()` mostly not at all. | the factories, one service per context. | Eager services created in dependency order, others lazily; two-phase shutdown in reverse order. |
| [Unreal Engine subsystems](https://dev.epicgames.com/documentation/en-us/unreal-engine/programming-subsystems-in-unreal-engine) | `InitializeDependency<T>()` inside `Initialize()`. | At runtime; a cycle not at all. | the owner (engine, game instance, ...). | `Initialize()` after its requested dependencies; `Deinitialize()` order unspecified. |
| [keel](https://github.com/mcreduardo/keel) | `keel::uses<...>`, the constructor's parameter. | At compile time. | the `keel::app`. | Derived from the graph, for construction, every stage and destruction, with rollback. |

Fruit and Boost.DI are good libraries, and they solve a different problem: building object graphs, fine-grained, from constructor signatures. KeyedService and Unreal's subsystems are closer in spirit, coarse services with a lifecycle and an owner, but they're part of their codebases, not something easy to pick up and use in your own `main()`.

Outside C++, this is a solved problem, mostly at the framework level. Go's [fx](https://pkg.go.dev/go.uber.org/fx) runs `OnStart` hooks "in dependency order" and, on shutdown, "the order is reversed". Erlang/OTP's [supervisors](https://www.erlang.org/doc/system/sup_princ.html) start children in the order of their specification and terminate them in reverse. systemd does it for whole processes. The idea is old. What C++ adds is the chance to check it before the program runs.

That's also why I don't call keel a DI framework. "DI framework" brings along some preconceived notions. Magic wiring - keel has a little of it (it fills the constructor's parameter by type). Runtime surprises, not in keel. Containers that own your objects in ways you can't see - keel has a simple explicit list, no secrets. keel's main job is the part DI frameworks are least known for: **lifecycle and composition, not injection.**

## Key Takeaway

Yes, keel's `getComponent<T>()` was a service locator. But what made the service locator an anti-pattern was that its dependencies were hidden and unchecked. Declare them and check them, and most of the argument goes away. What remained was two-phase initialization and testing by composition, and for coarse components with a lifecycle, I still think that was a fair trade.

keel 0.3 removed both. Once the constructor became the initialization, the same checked declaration could become the constructor's parameter: constructor injection, with the order and the lifecycle still derived from the graph.

> Next (WIP): component interfaces, swapping implementations for tests, and letting configuration decide what runs.
