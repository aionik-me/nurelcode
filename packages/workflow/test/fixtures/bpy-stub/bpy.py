# A stand-in for Blender's bpy, enough for nurel_bpy's bake_pbr to set up a bake of one material
# without Blender: node trees whose links the test reads back, a scene with an engine and samples,
# and a bake that fails as Cycles' bake can (test/blender.test.js).
from types import SimpleNamespace as NS

KINDS = {"ShaderNodeBsdfPrincipled": "BSDF_PRINCIPLED", "ShaderNodeOutputMaterial": "OUTPUT_MATERIAL", "ShaderNodeEmission": "EMISSION", "ShaderNodeTexImage": "TEX_IMAGE"}


class Socket:
    def __init__(self, node, name):
        self.node, self.name, self.links, self.default_value = node, name, [], 0.5


class Node:
    def __init__(self, kind):
        self.type = KINDS.get(kind, kind)
        self.inputs = {name: Socket(self, name) for name in ("Base Color", "Roughness", "Metallic", "Normal", "Alpha", "Surface", "Color", "Vector")}
        self.outputs = {name: Socket(self, name) for name in ("BSDF", "Emission", "Color", "UV", "Normal")}
        self.select, self.image = False, None


class Nodes(list):
    active = None

    def new(self, kind):
        node = Node(kind)
        self.append(node)
        return node

    def remove(self, node):
        self[:] = [each for each in self if each is not node]
        for each in self:
            for socket in each.inputs.values():
                socket.links = [link for link in socket.links if link.from_node is not node]


class Links:
    def new(self, source, sink):
        sink.links = [NS(from_socket=source, to_socket=sink, from_node=source.node)]


class Tree:
    def __init__(self):
        self.nodes, self.links = Nodes(), Links()
        self.bsdf, self.output = self.nodes.new("ShaderNodeBsdfPrincipled"), self.nodes.new("ShaderNodeOutputMaterial")
        self.links.new(self.bsdf.outputs["BSDF"], self.output.inputs["Surface"])

    def get_output_node(self, target):
        return self.output


class Image(dict):
    def __init__(self, name):
        super().__init__()
        self.name, self.colorspace_settings = name, NS(name="sRGB")

    def pack(self):
        pass


class Objects(list):
    active = None


# Materials and objects are keys of nurel_bpy's dicts, by identity as Blender's are.
class Thing:
    def __init__(self, **fields):
        self.__dict__.update(fields)


def bake(**options):
    raise RuntimeError("Cycles could not bake: out of memory")


material = Thing(name="Paint", users=1, node_tree=Tree())
part = Thing(name="Part", type="MESH", material_slots=[NS(material=material)], data=NS(uv_layers=[NS(name="UVMap", active_render=True)], polygons=[]), select_set=lambda selected: None)
types = NS(ID=type("ID", (), {}))
context = NS(scene=NS(render=NS(engine="BLENDER_EEVEE_NEXT"), cycles=NS(samples=64), objects=[part]), view_layer=NS(update=lambda: None, objects=Objects([part])))
data = NS(images=NS(new=lambda name, width, height: Image(name)))
ops = NS(object=NS(bake=bake))
