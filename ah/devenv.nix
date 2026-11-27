{ pkgs, ... }:
{
  packages = with pkgs; [
    go
    buf
    protoc-gen-go
    sqlite
  ];
}
