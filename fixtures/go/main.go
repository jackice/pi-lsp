package main

import "fmt"

type Greeter struct{ Name string }

func (g Greeter) Greet() string { return fmt.Sprintf("hi %s", g.Name) }

func main() {
	g := Greeter{Name: "g0"}
	fmt.Println(g.Greet())
}
