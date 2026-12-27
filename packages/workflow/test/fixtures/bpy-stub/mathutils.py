# A stand-in for Blender's mathutils, enough for nurel_bpy's module constants.
class Matrix:
    @staticmethod
    def Identity(size):
        return Matrix()

    @staticmethod
    def Rotation(angle, size, axis):
        return Matrix()


def Vector(values):
    return tuple(values)
